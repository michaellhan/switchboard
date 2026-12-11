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

/// One task as a conversation: what you asked on the right, what the agent said on the left, and what it did in
/// between folded into one quiet line. Its header stays put above, and the box to message the session below.
struct TaskDetailView: View {
    @EnvironmentObject var store: Store
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.accessibilityReduceMotion) private var still
    let id: Int
    @State private var task: TaskItem?
    @State private var events: [TaskEvent] = []
    @State private var messages: [SessionMessage] = []
    /// The conversation, rebuilt from the three above after each load.
    @State private var blocks: [Block] = []
    @State private var problem: String?
    @State private var sayProblem: String?
    /// Work lines opened onto their steps and long messages opened in full, by block id. Kept here so a
    /// refresh leaves them as they are.
    @State private var opened: Set<String> = []
    @State private var sideOpen = false
    /// False until the first load is drawn: nothing animates in on the way.
    @State private var ready = false
    /// How far the transcript is from its end: 0 at the end, 1 a little off, 2 far enough to offer a way back.
    @State private var away = 0
    /// Counts up each time the transcript should go to its end.
    @State private var chase = 0
    /// Where the reply box starts on screen.
    @State private var replyTop: CGFloat = .greatestFiniteMagnitude
    @State private var column: CGFloat = 744
    /// The width of the whole pane, side chat included.
    @State private var pane: CGFloat = 752
    /// Too narrow to show the task and the side chat next to each other.
    private var tight: Bool { pane < 700 }

    private var approvals: [Approval] { (store.tasks?.approvals ?? []).filter { $0.task_id == id } }
    private var side: [SessionMessage] { messages.filter { $0.kind == "side" } }
    private var waiting: [SessionMessage] { messages.filter { $0.kind != "side" && $0.state == "pending" } }
    private var live: Bool { task?.isLive ?? false }
    /// An iPhone: the navigation bar carries the title and the actions. Wider, the header does.
    private var compact: Bool { sizeClass == .compact }
    private var gutter: CGFloat { compact ? 16 : 24 }

    var body: some View {
        // Wide, the side chat is a column of its own beside the task. On an iPhone it comes up as a sheet.
        // In a window too narrow for both, it covers the task until it's closed.
        HStack(spacing: 0) {
            conversation
            if sideOpen && !compact && !tight {
                Rectangle().fill(Theme.rule).frame(width: 1).ignoresSafeArea()
                SideChat(task: id, messages: side, close: { toggleSide() }, reload: { await load() })
                    .frame(width: min(380, max(320, pane * 0.4)))
                    .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .overlay {
            if sideOpen && !compact && tight {
                SideChat(task: id, messages: side, close: { toggleSide() }, reload: { await load() })
                    .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .clipped()
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { pane = $0 }
        .background(Theme.bg)
        .sheet(isPresented: Binding(get: { sideOpen && compact }, set: { if !$0 { sideOpen = false } })) {
            SideChat(task: id, messages: side, close: { sideOpen = false }, reload: { await load() })
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .navigationTitle(task?.title ?? "Task #\(id)")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if compact, let t = task {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if let l = link(t) {
                        Link(destination: l) { Image(systemName: "arrow.up.right") }.accessibilityLabel("Open")
                    }
                    if t.canRetry {
                        Button { retry(t) } label: { Image(systemName: "arrow.clockwise") }.accessibilityLabel("Retry")
                    }
                    Button { toggleSide() } label: {
                        HStack(spacing: 3) {
                            Image(systemName: sideOpen ? "bubble.left.fill" : "bubble.left")
                            if !side.isEmpty { Text("\(side.count)").font(.caption.weight(.semibold).monospacedDigit()) }
                        }
                    }
                    .accessibilityLabel(side.isEmpty ? "Side chat" : "Side chat, \(side.count) asked")
                }
            }
        }
        #endif
        .onChange(of: approvals) { rebuild() }
        // A running task is followed more closely than a finished one.
        .task(id: id) {
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(live ? 1.5 : 4))
            }
        }
    }

    private func toggleSide() {
        withAnimation(still ? nil : .easeOut(duration: 0.2)) { sideOpen.toggle() }
    }

    private var conversation: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let t = task {
                        ForEach(blocks) { b in
                            view(b, t).transition(.asymmetric(insertion: .opacity.combined(with: .offset(y: 5)), removal: .identity))
                        }
                        // How far the end of the transcript sits below the top of the reply box, measured on
                        // screen so it holds whatever the scroll view makes of its insets.
                        Color.clear.frame(height: 1).id("end")
                            .onGeometryChange(for: Int.self) { g in
                                let gap = g.frame(in: .global).maxY - replyTop
                                return gap > 240 ? 2 : gap > 80 ? 1 : 0
                            } action: { away = $0 }
                    } else if let problem {
                        Text(problem).foregroundStyle(Theme.bad)
                    } else {
                        ProgressView().frame(maxWidth: .infinity).padding(.top, 60)
                    }
                }
                .frame(maxWidth: 744, alignment: .leading)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { column = $0 }
                .padding(.horizontal, gutter)
                .padding(.top, 18)
                .padding(.bottom, 14)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: chase) { old, _ in
                // It opens at the end without a move; after that it glides there.
                if old == 0 { proxy.scrollTo("end", anchor: .bottom) }
                // New blocks are laid out a beat after they're set; go to the end once they have their height.
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(60))
                    withAnimation(old == 0 || still ? nil : .easeOut(duration: 0.24)) { proxy.scrollTo("end", anchor: .bottom) }
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                if let t = task { header(t) }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if let t = task {
                    ReplyBox(task: t, waiting: waiting, problem: sayProblem, run: { await say($0) }, sent: { chase += 1 })
                        .overlay(alignment: .top) { jump }
                        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY.rounded() } action: { replyTop = $0 }
                }
            }
        }
    }

    // MARK: The header

    @ViewBuilder private func header(_ t: TaskItem) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                if !compact {
                    Text(t.title).font(.system(size: 15, weight: .semibold)).lineLimit(1).truncationMode(.tail).help(t.title)
                }
                HStack(spacing: 6) {
                    Lamp(color: Tint.task(t), live: t.isLive && t.status != "queued")
                    Text(sub(t)).lineLimit(1).truncationMode(.tail)
                }
                .font(.system(size: 12.5))
                .foregroundStyle(Theme.muted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !compact {
                HStack(spacing: 2) {
                    if let l = link(t) {
                        Link(destination: l) { ghost("arrow.up.right", "Open") }.buttonStyle(GhostButton())
                    }
                    if t.canRetry {
                        Button { retry(t) } label: { ghost("arrow.clockwise", "Retry") }.buttonStyle(GhostButton())
                    }
                    // Open, the side chat has its own close button.
                    if !sideOpen { Button { toggleSide() } label: {
                        HStack(spacing: 6) {
                            ghost("bubble.left", "Side chat")
                            if !side.isEmpty {
                                Text("\(side.count)")
                                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(Theme.text)
                                    .padding(.horizontal, 4)
                                    .frame(minWidth: 16, minHeight: 16)
                                    .background(Theme.text.opacity(0.1), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            }
                        }
                    }
                    .buttonStyle(GhostButton())
                    .help("Ask about this task without interrupting it") }
                }
            }
        }
        .frame(maxWidth: 744)
        .padding(.horizontal, gutter)
        .padding(.top, compact ? 6 : 14)
        .padding(.bottom, compact ? 6 : 10)
        .frame(maxWidth: .infinity)
        .background(Theme.bg)
        // The transcript slips under the header through a short fade.
        .overlay(alignment: .bottom) {
            LinearGradient(colors: [Theme.bg, Theme.bg.opacity(0)], startPoint: .top, endPoint: .bottom)
                .frame(height: 14)
                .offset(y: 14)
                .allowsHitTesting(false)
        }
    }

    private func ghost(_ icon: String, _ text: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: icon).font(.system(size: 11, weight: .medium))
            Text(text)
        }
    }

    /// "Running · Codex gpt-x · sites/website · mini · sb/12 · plan only · uses Gmail · #12"
    private func sub(_ t: TaskItem) -> AttributedString {
        var out = AttributedString(Names.status[t.status] ?? t.status)
        out.swiftUI.foregroundColor = Theme.text
        out.swiftUI.font = .system(size: 12.5, weight: .medium)
        var dot = AttributedString(" · ")
        dot.swiftUI.foregroundColor = Theme.muted.opacity(0.5)
        if let v = t.vendor {
            var model = AttributedString(t.model.map { " " + $0 } ?? "")
            model.swiftUI.font = .system(size: 11.5, design: .monospaced)
            out += dot + AttributedString(Names.vendor(v, store.state)) + model
        }
        var bits = [t.repo.isEmpty ? "no repo" : t.repo]
        if let h = t.host { bits.append(h) }
        if let b = t.branch { bits.append(b) }
        if t.mode != "ask" { bits.append(Modes.name[t.mode] ?? t.mode) }
        if !t.tools.isEmpty { bits.append("uses " + t.tools.map(Connectors.short).joined(separator: ", ")) }
        bits.append("#\(t.id)")
        for bit in bits { out += dot + AttributedString(bit) }
        return out
    }

    // MARK: The conversation

    @ViewBuilder private func view(_ b: Block, _ t: TaskItem) -> some View {
        switch b.kind {
        case .you(let text, let long):
            Bubble(text: text, width: column * 0.82, shut: long ? !opened.contains(b.id) : nil) { flip(b.id) }
                .padding(.top, b.id == "p" ? 0 : 12)
        case .work(let work):
            WorkRow(work: work, open: opened.contains(b.id)) { flip(b.id) }
        case .said(let text, let who):
            VStack(alignment: .leading, spacing: 6) {
                if who, let v = t.vendor {
                    HStack(spacing: 7) {
                        Lamp(color: Tint.vendor(v))
                        Text(Names.vendor(v, store.state)).font(.system(size: 12.5, weight: .semibold))
                    }
                }
                Markdown(text: text).equatable()
            }
        case .problem(let text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "exclamationmark.triangle").font(.system(size: 12))
                Text(text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
            .font(.system(size: 14))
            .foregroundStyle(Theme.bad)
        case .card(let title, let text):
            VStack(alignment: .leading, spacing: 6) {
                SectionLabel(title)
                Markdown(text: text).equatable()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        case .approval(let approval):
            ApprovalCard(approval: approval)
        case .next:
            HStack(spacing: 12) {
                Text("That's the plan. Nothing has been changed yet.")
                    .font(.system(size: 13.5))
                    .foregroundStyle(Theme.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                // The same session carries the plan out, asking first as usual.
                Button("Go ahead") { Task { await say { try await store.message(task: id, text: "Go ahead with the plan.", mode: "ask") } } }
                    .buttonStyle(InkButton())
            }
        case .live(let doing, let since):
            HStack(spacing: 8) {
                if let doing {
                    Shimmer(doing)
                    Elapsed(since: since)
                } else {
                    Lamp(color: Theme.warn, live: true)
                    Text("Waiting for your OK").foregroundStyle(Theme.muted)
                }
            }
            .font(.system(size: 13))
        }
    }

    /// Back to the latest, offered once the transcript is scrolled well away from its end.
    private var jump: some View {
        Button { chase += 1 } label: {
            Image(systemName: "arrow.down")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(Theme.muted)
                .frame(width: 32, height: 28)
                .background {
                    RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Theme.surface)
                        .shadow(color: .black.opacity(0.1), radius: 4, y: 2)
                }
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.rule, lineWidth: 1))
                #if os(iOS)
                .frame(width: 44, height: 44)
                #endif
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Jump to the latest")
        .offset(y: -20)
        .opacity(away == 2 ? 1 : 0)
        .allowsHitTesting(away == 2)
        .animation(.easeOut(duration: 0.15), value: away)
    }

    private func flip(_ key: String) {
        withAnimation(still ? nil : .easeOut(duration: 0.15)) {
            if opened.remove(key) == nil { opened.insert(key) }
        }
    }

    private func retry(_ t: TaskItem) {
        Task {
            await store.act(t.id, "retry")
            await load()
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
            let seen = events.last?.id ?? 0
            events.append(contentsOf: d.events.filter { $0.id > seen })
            task = d.task
            messages = d.messages
            problem = nil
            rebuild()
        } catch {
            if task == nil { problem = error.localizedDescription }
        }
    }

    /// Draw the conversation again if it changed. New blocks ease in once the first load is on screen, and the
    /// transcript follows them unless it has been scrolled away from its end.
    private func rebuild() {
        guard let t = task else { return }
        let next = Transcript.blocks(t, events: events, approvals: approvals) { Names.vendor($0, store.state) }
        guard next != blocks else { return }
        let follow = !ready || away == 0
        withAnimation(ready && !still ? .timingCurve(0.2, 0.8, 0.2, 1, duration: 0.24) : nil) { blocks = next }
        ready = true
        if follow { chase += 1 }
    }
}
