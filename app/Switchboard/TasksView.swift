import SwiftUI

/// Dedicated iPhone Tasks home screen: large native title, quick filters, spacious 2-line task cards,
/// compact quota status pill in the toolbar, and a floating New Task button.
struct PhoneTasksHome: View {
    @EnvironmentObject var store: Store
    let go: (Route) -> Void
    let openQuota: () -> Void
    @StateObject private var actions = TaskActions()
    @State private var search = ""
    @State private var archived = false
    @State private var scope: Scope = .all
    @State private var synced = false
    @FocusState private var searching: Bool

    private enum Scope: String, CaseIterable {
        case all = "All"
        case active = "Active"
        case needs = "Needs you"
        case pinned = "Pinned"
    }

    private var needsCount: Int {
        (store.tasks?.approvals.count ?? 0) + (store.tasks?.questions.count ?? 0)
    }

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            List {
                Group {
                    searchAndFilters
                        .padding(.top, 2)
                        .padding(.bottom, 4)

                    if let e = store.error {
                        HStack(spacing: 10) {
                            IconBadge(systemName: "exclamationmark.triangle.fill", color: Theme.bad, size: 28)
                            Text(e).font(.ui(.callout)).foregroundStyle(Theme.bad)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .card(padding: 12)
                        .padding(.bottom, 6)
                    }

                    if let d = store.tasks {
                        if (!d.approvals.isEmpty || !d.questions.isEmpty) && (scope == .all || scope == .needs) {
                            phoneSectionHeader("Needs you", count: d.approvals.count + d.questions.count, accent: Theme.warn)
                            ForEach(d.approvals) { ApprovalCard(approval: $0).padding(.bottom, 8) }
                            ForEach(store.askCards) { QuestionCard(ask: $0).padding(.bottom, 8).id("q\($0.id)") }
                        }

                        if store.listLoaded {
                            let all = store.listed
                            let shown = all.filter { !$0.archived }
                            let pinned = shown.filter(\.pinned)
                            let live = shown.filter { $0.isLive && !$0.pinned }
                            let rest = shown.filter { !$0.isLive && !$0.pinned }
                            let put = all.filter(\.archived)

                            switch scope {
                            case .all:
                                phoneSection("Pinned", pinned, now: d.now)
                                phoneSection("Running", live, now: d.now, accent: Theme.ok)
                                phoneSection(store.query.isEmpty ? "Recent" : "Found", rest, now: d.now)
                                phoneSection("Archived", put, now: d.now)
                                if all.isEmpty { emptyState }
                            case .active:
                                let active = shown.filter(\.isLive)
                                if active.isEmpty {
                                    emptyFiltered("No running tasks", detail: "Tasks you start will appear here while agents work on them.")
                                } else {
                                    phoneSection("Running", active, now: d.now, accent: Theme.ok)
                                }
                            case .needs:
                                let needing = shown.filter { store.needsYou($0.id) }
                                if d.approvals.isEmpty && d.questions.isEmpty && needing.isEmpty {
                                    emptyFiltered("All caught up", detail: "No approvals or questions are waiting on you.")
                                } else if !needing.isEmpty {
                                    phoneSection("Tasks waiting", needing, now: d.now, accent: Theme.warn)
                                }
                            case .pinned:
                                if pinned.isEmpty {
                                    emptyFiltered("No pinned tasks", detail: "Swipe right on any task to pin it to the top.")
                                } else {
                                    phoneSection("Pinned", pinned, now: d.now)
                                }
                            }

                            if store.hasMore && scope == .all {
                                Button { Task { await store.loadMore() } } label: {
                                    HStack(spacing: 8) {
                                        if store.loadingMore { ProgressView().controlSize(.small) }
                                        Text(store.loadingMore ? "Loading…" : "Load older tasks")
                                    }
                                    .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(QuietButton())
                                .disabled(store.loadingMore)
                                .padding(.top, 10)
                            }
                        } else {
                            ProgressView().frame(maxWidth: .infinity).padding(.vertical, 32)
                        }
                    } else if !store.configured {
                        VStack(spacing: 12) {
                            IconBadge(systemName: "link.badge.plus", color: Theme.muted, size: 42)
                            Text("Connect to Switchboard").font(.ui(.headline))
                            Text("Pair this iPhone or enter your server address in Settings.")
                                .font(.ui(.callout))
                                .foregroundStyle(Theme.muted)
                                .multilineTextAlignment(.center)
                            Button("Open Settings") { go(.settings) }
                                .buttonStyle(InkButton())
                                .padding(.top, 4)
                        }
                        .frame(maxWidth: .infinity)
                        .card(padding: 20)
                        .padding(.top, 12)
                    } else if store.error == nil {
                        ProgressView().frame(maxWidth: .infinity).padding(.vertical, 32)
                    }

                    // Bottom breathing room so the last card scrolls cleanly above the floating New Task button.
                    Color.clear.frame(height: 84)
                }
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Theme.bg)
            .environment(\.defaultMinListRowHeight, 1)
            .scrollDismissesKeyboard(.immediately)
            .refreshable { await store.refresh() }

            if store.configured {
                FloatingComposeButton { go(.compose) }
                    .padding(.trailing, 18)
                    .padding(.bottom, 16)
            }
        }
        .background(Theme.bg)
        .navigationTitle("Tasks")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Mark(size: 22)
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                QuotaDotsPill(action: openQuota)
                Menu {
                    Toggle("Show archived", isOn: $archived)
                } label: {
                    Image(systemName: archived ? "archivebox.fill" : "line.3.horizontal.decrease.circle")
                        .font(.ui(16, weight: .medium))
                        .foregroundStyle(archived ? Theme.text : Theme.muted)
                }
                .accessibilityLabel(archived ? "Filter: archived tasks are shown" : "Filter")
            }
        }
        #endif
        .taskDialogs(actions, store: store, showing: nil, go: go)
        .onAppear {
            search = store.query
            archived = store.showArchived
            synced = true
        }
        .task(id: search) {
            if !search.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
            guard synced, !Task.isCancelled else { return }
            await store.filter(query: search, archived: archived)
        }
        .onChange(of: archived) { if synced { Task { await store.filter(query: search, archived: archived) } } }
    }

    private var searchAndFilters: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.ui(14, weight: .medium))
                    .foregroundStyle(Theme.muted)
                TextField("Search tasks", text: $search)
                    .textFieldStyle(.plain)
                    .font(.ui(.body))
                    .focused($searching)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .submitLabel(.search)
                    #endif
                if !search.isEmpty {
                    Button { search = "" } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.ui(15))
                            .foregroundStyle(Theme.faint)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear search")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(searching ? Theme.text.opacity(0.24) : Theme.rule, lineWidth: 1))

            let shown = store.listed.filter { !$0.archived }
            let liveCount = shown.filter(\.isLive).count
            let pinCount = shown.filter(\.pinned).count
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    filterChip(.all, count: nil)
                    filterChip(.active, count: liveCount > 0 ? liveCount : nil)
                    if needsCount > 0 || scope == .needs {
                        filterChip(.needs, count: needsCount > 0 ? needsCount : nil, tint: Theme.warn)
                    }
                    if pinCount > 0 || scope == .pinned {
                        filterChip(.pinned, count: pinCount > 0 ? pinCount : nil)
                    }
                }
                .padding(.vertical, 1)
            }
        }
    }

    private func filterChip(_ s: Scope, count: Int?, tint: Color? = nil) -> some View {
        let on = scope == s
        return Button { withAnimation(.easeOut(duration: 0.16)) { scope = s } } label: {
            HStack(spacing: 5) {
                if let tint, !on { Circle().fill(tint).frame(width: 6, height: 6) }
                Text(s.rawValue).font(.ui(13, weight: on ? .semibold : .medium))
                if let count {
                    Text("\(count)")
                        .font(.ui(11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(on ? Theme.bg.opacity(0.8) : Theme.muted)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(on ? Theme.bg.opacity(0.18) : Theme.text.opacity(0.07), in: Capsule())
                }
            }
            .foregroundStyle(on ? Theme.bg : Theme.text)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(on ? Theme.text : Theme.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(on ? Theme.text : Theme.rule, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private func phoneSectionHeader(_ title: String, count: Int? = nil, accent: Color = Theme.muted) -> some View {
        HStack(spacing: 6) {
            Text(title.uppercased())
                .font(.ui(11, weight: .semibold, design: .monospaced))
                .tracking(0.8)
                .foregroundStyle(accent == Theme.muted ? Theme.muted : accent)
            if let count {
                Text("\(count)")
                    .font(.ui(11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Theme.muted)
            }
            Spacer()
        }
        .padding(.top, 14)
        .padding(.bottom, 7)
        .padding(.horizontal, 2)
    }

    @ViewBuilder private func phoneSection(_ title: String, _ tasks: [TaskItem], now: Double, accent: Color = Theme.muted) -> some View {
        if !tasks.isEmpty {
            phoneSectionHeader(title, count: tasks.count, accent: accent)
            ForEach(tasks.map { (key: "\(title) \($0.id)", task: $0) }, id: \.key) { item in
                phoneRow(item.task, now: now)
                    .padding(.bottom, 9)
            }
        }
    }

    private func phoneRow(_ t: TaskItem, now: Double) -> some View {
        let needs = store.needsYou(t.id)
        let statusColor = needs ? Theme.warn : Tint.task(t)
        let statusWord = needs ? "Needs you" : (Names.status[t.status] ?? t.status)
        let isLive = needs || (t.isLive && t.status != "queued")
        let repoShort = t.place == "no repo" ? nil : t.shortPlace

        return Button { go(.task(t.id)) } label: {
            VStack(alignment: .leading, spacing: 9) {
                HStack(alignment: .top, spacing: 10) {
                    Text(t.title)
                        .font(.ui(15.5, weight: .medium))
                        .foregroundStyle(t.archived ? Theme.muted : Theme.text)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    HStack(spacing: 5) {
                        if store.isUnread(t) { UnreadDot(size: Zoom.fit(9)) }
                        if t.pinned {
                            Image(systemName: "pin.fill")
                                .font(.ui(10))
                                .foregroundStyle(Theme.faint)
                        }
                        Text(When.short(t.updatedAt, now: now))
                            .font(.ui(12, design: .monospaced).monospacedDigit())
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.top, 2)
                }

                HStack(spacing: 7) {
                    StatusPill(text: statusWord, color: statusColor, live: isLive)
                    if let v = t.vendor, !v.isEmpty {
                        HStack(spacing: 4) {
                            Circle().fill(Tint.vendor(v)).frame(width: 6, height: 6)
                            Text(Names.vendor(v, store.state))
                                .font(.ui(12, weight: .medium))
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                        }
                    }
                    if let repoShort {
                        HStack(spacing: 3.5) {
                            Image(systemName: "folder").font(.ui(10))
                            Text(repoShort).lineLimit(1)
                        }
                        .font(.ui(12))
                        .foregroundStyle(Theme.muted)
                    }
                    Spacer(minLength: 0)
                    AutomationBadge(task: t.id)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 13)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                RoundedRectangle(cornerRadius: 15, style: .continuous)
                    .fill(Theme.surface)
                    .shadow(color: .black.opacity(0.045), radius: 8, y: 2)
            }
            .overlay(
                RoundedRectangle(cornerRadius: 15, style: .continuous)
                    .strokeBorder(needs ? Theme.warn.opacity(0.45) : Theme.rule, lineWidth: needs ? 1.25 : 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
        }
        .buttonStyle(.plain)
        .contextMenu { TaskMenuItems(task: t) { actions.run($0, t, store: store, go: go) } }
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button { actions.run(.pin, t, store: store, go: go) } label: {
                Label(t.pinned ? "Unpin" : "Pin", systemImage: t.pinned ? "pin.slash" : "pin")
            }
            .tint(Theme.muted)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            Button { actions.run(.archive, t, store: store, go: go) } label: {
                Label(t.archived ? "Unarchive" : "Archive", systemImage: "archivebox")
            }
            .tint(Theme.muted)
            Button { actions.run(.delete, t, store: store, go: go) } label: {
                Label("Delete", systemImage: "trash")
            }
            .tint(Theme.bad)
        }
    }

    private var emptyState: some View {
        VStack(spacing: 10) {
            Mark(size: 36)
            Text(store.query.isEmpty ? "No tasks yet" : "No matches")
                .font(.ui(.headline))
            Text(store.query.isEmpty ? "Start a task and Switchboard will route it to the best available agent." : "No task matches \u{201C}\(store.query)\u{201D}.")
                .font(.ui(.callout))
                .foregroundStyle(Theme.muted)
                .multilineTextAlignment(.center)
            if store.query.isEmpty {
                Button("Start a task") { go(.compose) }
                    .buttonStyle(InkButton())
                    .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 44)
        .padding(.horizontal, 20)
    }

    private func emptyFiltered(_ title: String, detail: String) -> some View {
        VStack(spacing: 6) {
            Text(title).font(.ui(.headline))
            Text(detail).font(.ui(.callout)).foregroundStyle(Theme.muted).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 44)
        .padding(.horizontal, 20)
    }
}

/// The left column: new task, a search, approvals waiting on you, the tasks, and the vendors' quota at the bottom.
struct Sidebar: View {
    @EnvironmentObject var store: Store
    let current: Route?
    let go: (Route) -> Void
    @StateObject private var actions = TaskActions()
    /// What is typed in the search field; the list follows a moment after typing stops.
    @State private var search = ""
    @State private var archived = false
    /// The two above have been set from the store's filter (it outlives this view).
    @State private var synced = false
    @State private var overFilter = false
    @FocusState private var searching: Bool

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                HStack(spacing: 8) {
                    Mark()
                    Text("Switchboard").font(.ui(.headline))
                }
                .titleBarWords()
                Spacer()
                Button { go(.settings) } label: {
                    Image(systemName: "gearshape").font(.ui(.body)).frame(width: 30, height: 30).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(current == .settings ? Theme.text : Theme.muted)
                .keyboardShortcut(",", modifiers: .command)
                .help("Settings (⌘,)")
                .accessibilityLabel("Settings")
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 8)
            .actsAsTitleBar()

            searchBar
            list
            QuotaStrip(selected: current == .quota) { go(.quota) }
        }
        .background { SidebarBackground() }
        .taskDialogs(actions, store: store, showing: current, go: go)
        .onAppear {
            search = store.query
            archived = store.showArchived
            synced = true
        }
        // The server does the searching: ask once typing has paused.
        .task(id: search) {
            if !search.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
            guard synced, !Task.isCancelled else { return }
            await store.filter(query: search, archived: archived)
        }
        .onChange(of: archived) { if synced { Task { await store.filter(query: search, archived: archived) } } }
        // ⌘F goes to the search field.
        .background {
            Button("Search tasks") { searching = true }
                .keyboardShortcut("f", modifiers: .command)
                .opacity(0)
                .accessibilityHidden(true)
        }
    }

    /// Search, and whether archived tasks are listed.
    private var searchBar: some View {
        HStack(spacing: 4) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").font(.ui(11, weight: .medium)).foregroundStyle(Theme.muted)
                TextField("Search tasks", text: $search)
                    .textFieldStyle(.plain)
                    .font(.ui(.callout))
                    .focused($searching)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .submitLabel(.search)
                    #else
                    .onExitCommand {
                        search = ""
                        searching = false
                    }
                    #endif
                    .accessibilityLabel("Search tasks")
                if !search.isEmpty {
                    Button { search = "" } label: {
                        Image(systemName: "xmark.circle.fill").font(.ui(12)).foregroundStyle(Theme.faint).roomToTap()
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear the search")
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, Theme.tap - 1)
            .background(searching ? Theme.surface : Theme.text.opacity(0.055), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(searching ? Theme.text.opacity(0.22) : Color.clear, lineWidth: 1))
            Menu {
                Toggle("Show archived", isOn: $archived)
            } label: {
                Image(systemName: archived ? "archivebox.fill" : "line.3.horizontal.decrease")
                    .font(.ui(12, weight: .medium))
                    .foregroundStyle(archived || overFilter ? Theme.text : Theme.muted)
                    .frame(width: 30, height: 30)
                    #if os(iOS)
                    .frame(width: 40, height: 44)
                    #endif
                    .contentShape(Rectangle())
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            .menuIndicator(.hidden)
            .fixedSize()
            .background(Theme.text.opacity(overFilter ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .onPointer { overFilter = $0 }
            .help("Filter the list")
            .accessibilityLabel(archived ? "Filter: archived tasks are shown" : "Filter")
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .padding(.bottom, 6)
    }

    /// The rows scroll in a List on an iPhone, where a row can be swiped; on a Mac in a plain stack.
    private var list: some View {
        ScrollViewReader { proxy in
            // After the next question is laid out: the one before may have been taller and scrolled down. Only as far
            // as it takes, so a card in full view stays put. A List finds whole rows only, a stack any view in them.
            scroller.environment(\.showCard) { id in
                #if os(iOS)
                Task { proxy.scrollTo(id) }
                #else
                Task { proxy.scrollTo(id + "-top") }
                #endif
            }
        }
    }

    @ViewBuilder private var scroller: some View {
        #if os(iOS)
        List {
            Group {
                rows
                Color.clear.frame(height: 10)
            }
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 1, leading: 8, bottom: 1, trailing: 8))
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .environment(\.defaultMinListRowHeight, 1)
        .scrollDismissesKeyboard(.immediately)
        .refreshable { await store.refresh() }
        #else
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 2) { rows }
                .padding(.horizontal, 8)
                .padding(.bottom, 12)
        }
        .refreshable { await store.refresh() }
        #endif
    }

    @ViewBuilder private var rows: some View {
        Button { go(.compose) } label: {
            HStack(spacing: 9) {
                Image(systemName: "square.and.pencil").frame(width: 16)
                Text("New task")
                Spacer()
            }
            .font(.ui(13))
            .rowBackground(selected: current == .compose)
        }
        .buttonStyle(.plain)
        .keyboardShortcut("n", modifiers: .command)
        AutomationsRow(selected: current == .automations) { go(.automations) }

        if let e = store.error {
            Label(e, systemImage: "exclamationmark.triangle.fill")
                .font(.ui(.caption))
                .foregroundStyle(Theme.bad)
                .padding(9)
        }
        if let d = store.tasks {
            if !d.approvals.isEmpty || !d.questions.isEmpty {
                SectionLabel("Needs you").sectionSpacing()
                // One line each, like the tasks below: the full card opens in a popover beside the sidebar, so a
                // long question doesn't push the task list down. The task's own conversation shows it in full too.
                ForEach(d.approvals) { a in
                    NeedsRow(title: a.summary, task: a.task_id, help: a.summary) { ApprovalCard(approval: a) }
                }
                ForEach(store.askCards) { q in
                    let first = q.questions.first
                    let title = first.map { $0.header.isEmpty ? $0.question : $0.header } ?? "A question"
                    // An answer that didn't get through closes the popover with its row; the row says so instead.
                    NeedsRow(title: title, task: q.task_id, help: first?.question ?? title, problem: store.unsent[q.id]?.problem) {
                        QuestionCard(ask: q)
                    }
                }
            }
            if store.listLoaded {
                let all = store.listed
                let shown = all.filter { !$0.archived }
                let pinned = shown.filter(\.pinned)
                let live = shown.filter { $0.isLive && !$0.pinned }
                let rest = shown.filter { !$0.isLive && !$0.pinned }
                let put = all.filter(\.archived)
                section("Pinned", pinned, now: d.now)
                section("Running", live, now: d.now)
                section(store.query.isEmpty ? "Earlier" : "Found", rest, now: d.now)
                section("Archived", put, now: d.now)
                if all.isEmpty {
                    Text(store.query.isEmpty ? (store.showArchived ? "No tasks yet, archived or not." : "No tasks yet.") : "No task matches \u{201C}\(store.query)\u{201D}.")
                        .font(.ui(.callout))
                        .foregroundStyle(Theme.muted)
                        .padding(9)
                }
                if store.hasMore {
                    Button { Task { await store.loadMore() } } label: {
                        HStack(spacing: 8) {
                            if store.loadingMore { ProgressView().controlSize(.small) }
                            Text(store.loadingMore ? "Loading…" : "Load more")
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(GhostButton())
                    .disabled(store.loadingMore)
                    .padding(.top, 8)
                }
            } else {
                ProgressView().controlSize(.small).padding(9)
            }
        } else if !store.configured {
            Text("Add your switchboard server in Settings.").font(.ui(.callout)).foregroundStyle(Theme.muted).padding(9)
        } else if store.error == nil {
            ProgressView().controlSize(.small).padding(9)
        }
    }

    /// A row is known by its section as well as its task. Known by the task alone, a row that moves to another section
    /// (it starts, finishes, is pinned) keeps the words, lamp and highlight it had in the old one: a lazy stack takes
    /// the two for the same view and doesn't draw it again.
    @ViewBuilder private func section(_ name: String, _ tasks: [TaskItem], now: Double) -> some View {
        if !tasks.isEmpty {
            SectionLabel(name).sectionSpacing()
            ForEach(tasks.map { (key: "\(name) \($0.id)", task: $0) }, id: \.key) { row($0.task, now: now) }
        }
    }

    private func row(_ t: TaskItem, now: Double) -> some View {
        Group {
        Button { go(.task(t.id)) } label: {
            // One line, as other harnesses list their chats: the title, and how long ago on the right. A light shows
            // only what wants attention (running, waiting on you, failed); the rest of the status is in the tooltip.
            let needs = store.needsYou(t.id)
            let lit = needs || t.isLive || ["failed", "deploy_failed"].contains(t.status)
            let unread = store.isUnread(t) && current != .task(t.id)
            let status = "\(Multi.tag(t))\(needs ? "Needs you" : Names.status[t.status] ?? t.status) · \(t.place) · \(When.ago(t.updatedAt, now: now))"
            HStack(spacing: 8) {
                Group {
                    if lit { Lamp(color: needs ? Theme.warn : Tint.task(t), live: needs || (t.isLive && t.status != "queued"), size: 7) }
                }
                .frame(width: 7)
                Text(t.title).font(.ui(13, weight: unread ? .semibold : .regular)).foregroundStyle(Theme.text).lineLimit(1)
                Spacer(minLength: 4)
                if unread { UnreadDot(size: Zoom.fit(7)) }
                AutomationBadge(task: t.id)
                Text(When.short(t.updatedAt, now: now))
                    .font(.ui(11).monospacedDigit())
                    .foregroundStyle(Theme.faint)
                    .lineLimit(1)
                    .fixedSize()
                if t.group != nil { Color.clear.frame(width: 22, height: 1) }
            }
            .rowBackground(selected: current == .task(t.id))
            .help(status)
            .accessibilityElement(children: .combine)
            .accessibilityValue(status)
        }
        .buttonStyle(.plain)
        .overlay(alignment: .trailing) { MultiChevron(task: t, showing: current) }
        .contextMenu { TaskMenuItems(task: t) { actions.run($0, t, store: store, go: go) } }
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button { actions.run(.pin, t, store: store, go: go) } label: {
                Label(t.pinned ? "Unpin" : "Pin", systemImage: t.pinned ? "pin.slash" : "pin")
            }
            .tint(Theme.muted)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            Button { actions.run(.archive, t, store: store, go: go) } label: {
                Label(t.archived ? "Unarchive" : "Archive", systemImage: "archivebox")
            }
            .tint(Theme.muted)
            // Not a destructive-role button: the row stays until the question is answered.
            Button { actions.run(.delete, t, store: store, go: go) } label: {
                Label("Delete", systemImage: "trash")
            }
            .tint(Theme.bad)
        }
        // A race's attempts or a split's parts, while it is unfolded.
        MultiSubRows(task: t, showing: current, go: go)
        }
    }
}

/// A task finished since you last opened it.
private struct UnreadDot: View {
    let size: CGFloat
    var body: some View {
        Circle().fill(Color.blue).frame(width: size, height: size)
            .accessibilityLabel("Unread")
            .help("Finished since you last looked")
    }
}

private extension View {
    func rowBackground(selected: Bool) -> some View {
        modifier(RowBackgroundModifier(selected: selected))
    }

    func sectionSpacing() -> some View {
        self.padding(.horizontal, 10).padding(.top, 16).padding(.bottom, 5)
    }
}

private struct RowBackgroundModifier: ViewModifier {
    let selected: Bool
    @State private var over = false

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)
        content
            .padding(.horizontal, 10)
            .padding(.vertical, 6.5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(selected ? Theme.selection : (over ? Theme.hover : Color.clear), in: shape)
            .contentShape(shape)
            .onPointer { over = $0 }
    }
}

/// The three subscriptions as lines at the foot of the sidebar: name, how much of the tightest window is used.
struct QuotaStrip: View {
    @EnvironmentObject var store: Store
    let selected: Bool
    let open: () -> Void
    @State private var over = false

    var body: some View {
        Button(action: open) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    SectionLabel("Quota")
                    Spacer()
                    Image(systemName: "chevron.right").font(.ui(9, weight: .bold)).foregroundStyle(Theme.faint)
                }
                ForEach(["claude", "codex", "agy"], id: \.self) { id in
                    QuotaStripRow(id: id, verdict: store.state?.vendors[id])
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(selected ? Theme.selection : (over ? Theme.hover : Color.clear))
            .overlay(alignment: .top) { Rectangle().fill(Theme.rule).frame(height: 1) }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onPointer { over = $0 }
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
            Text(Names.vendors[id] ?? id).font(.ui(.caption).weight(.medium)).foregroundStyle(Theme.text)
                .frame(width: 76, alignment: .leading)
            Meter(value: (used ?? 0) / 100, color: Tint.quota(verdict?.state ?? "unknown"))
            Text(used.map { "\(Int($0.rounded()))%" } ?? "–")
                .font(.ui(.caption2).monospaced().monospacedDigit())
                .foregroundStyle(Theme.muted)
                .frame(width: 34, alignment: .trailing)
        }
    }
}

/// A question or approval in the sidebar's "Needs you", as one row: what it is about and whose task. A click opens
/// its full card in a popover beside the sidebar; answering it there takes the row away, and the popover with it.
private struct NeedsRow<Card: View>: View {
    @EnvironmentObject var store: Store
    let title: String
    let task: Int
    let help: String
    /// Why the last answer didn't get through, shown under the title until it is sent again.
    var problem: String? = nil
    @ViewBuilder let card: () -> Card
    @State private var open = false
    /// The card's own height in the popover, which scrolls beyond `limit`.
    @State private var tall: CGFloat = 0

    private var limit: CGFloat {
        #if os(macOS)
        max(320, (NSScreen.main?.visibleFrame.height ?? 800) * 0.8)
        #else
        560
        #endif
    }

    var body: some View {
        Button { open.toggle() } label: {
            // Laid out like a task row below: a small lamp, then the words, then whose task.
            HStack(spacing: 8) {
                Lamp(color: problem == nil ? Theme.warn : Theme.bad, live: true, size: 7).frame(width: 7)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).lineLimit(1).truncationMode(.tail)
                    if let problem {
                        Text("Not sent: \(problem)")
                            .font(.ui(.caption))
                            .foregroundStyle(Theme.bad)
                            .lineLimit(2)
                    }
                }
                Spacer(minLength: 6)
                Text("#\(task)")
                    .font(.ui(11.5, design: .monospaced))
                    .foregroundStyle(Theme.muted)
            }
            .font(.ui(13))
            .rowBackground(selected: open)
        }
        .buttonStyle(.plain)
        .help(problem.map { "\(help)\n\nNot sent: \($0)" } ?? help)
        .accessibilityLabel("Needs you, task \(task): \(title)\(problem.map { ". Not sent: \($0)" } ?? "")")
        .popover(isPresented: $open, arrowEdge: .trailing) {
            ScrollViewReader { proxy in
                ScrollView {
                    card()
                        .frame(width: 380)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(8)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { tall = $0 }
                }
                .frame(width: 396, height: tall > 0 ? min(tall, limit) : nil)
                // The next question starts at its top, as in the sidebar's own scroller.
                .environment(\.showCard) { id in Task { proxy.scrollTo(id + "-top", anchor: .top) } }
            }
            .environmentObject(store)
                #if os(iOS)
                .presentationCompactAdaptation(.popover)
                #endif
        }
    }
}

/// A step an agent can't take without you.
struct ApprovalCard: View {
    @EnvironmentObject var store: Store
    let approval: Approval

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                StatusPill(text: "\(Names.vendor(approval.vendor, store.state)) asks", color: Theme.warn, live: true)
                Text("#\(approval.task_id)")
                    .font(.ui(11.5, design: .monospaced))
                    .foregroundStyle(Theme.muted)
                Spacer()
            }
            Text(approval.summary).font(.ui(.callout).weight(.semibold)).fixedSize(horizontal: false, vertical: true)
            if let d = approval.detail, !d.isEmpty {
                Text(d)
                    .font(.ui(.caption).monospaced())
                    .foregroundStyle(Theme.muted)
                    .lineLimit(6)
                    .textSelection(.enabled)
                    .padding(9)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.inset, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            }
            HStack(spacing: 8) {
                Button("Allow") { Task { await store.decide(approval.id, allow: true) } }.buttonStyle(InkButton())
                Button("Deny") { Task { await store.decide(approval.id, allow: false) } }.buttonStyle(QuietButton(tint: Theme.bad))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background {
            RoundedRectangle(cornerRadius: 15, style: .continuous)
                .fill(Theme.surface)
                .shadow(color: .black.opacity(0.05), radius: 10, y: 3)
        }
        .overlay(RoundedRectangle(cornerRadius: 15, style: .continuous).strokeBorder(Theme.warn.opacity(0.4), lineWidth: 1.25))
        .landingRing("a\(approval.id)")
    }
}

/// One task as a conversation: what you asked on the right, what the agent said on the left, and what it did in
/// between folded into one quiet line. Its header stays put above, and the box to message the session below.
struct TaskDetailView: View {
    private enum TranscriptOffset: Equatable { case end, offset(CGFloat) }
    @MainActor private static var transcriptOffsets: [String: [Int: TranscriptOffset]] = [:]

    @EnvironmentObject var store: Store
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.accessibilityReduceMotion) private var still
    let id: Int
    let go: (Route) -> Void
    @StateObject private var actions = TaskActions()
    /// The answer as it is being written (Follow.swift).
    @StateObject private var feed = LiveFeed()
    /// Whether this conversation has a public page, and the Share and Memory sheets (Insight.swift).
    @StateObject private var insight = InsightPanel()
    @ObservedObject private var multi = Multi.shared
    @State private var task: TaskItem?
    @State private var events: [TaskEvent] = []
    @State private var messages: [SessionMessage] = []
    /// The agent's own checklist, as of the last load.
    @State private var todos: [Todo] = []
    /// The conversation, rebuilt from the three above after each load.
    @State private var blocks: [Block] = []
    @State private var problem: String?
    @State private var sayProblem: String?
    /// Work lines opened onto their steps and long messages opened in full, by block id. Kept here so a
    /// refresh leaves them as they are.
    @State private var opened: Set<String> = []
    /// The panel open beside the task: the side chat or its changes.
    @State private var panel: Panel?
    /// A question typed after /btw, on its way into the side chat.
    @State private var question: String?
    /// Said for a moment after something was copied.
    @State private var flash: String?
    /// False until the first load is drawn: nothing animates in on the way.
    @State private var ready = false
    /// How far the transcript is from its end: 0 at the end, 1 a little off, 2 far enough to offer a way back.
    @State private var away = 0
    @State private var transcriptPosition = ScrollPosition(edge: .bottom)
    /// A message taken back before the agent had it, on its way into the reply box.
    @State private var returned: SessionMessage?
    /// What was just sent shows at once: here until the daemon's own list has it. `there`: the daemon has it.
    @State private var outbox: [(message: SessionMessage, there: Bool)] = []
    @State private var sends = 0
    /// The send under way: the next one waits for it, so they arrive in the order they were sent.
    @State private var lastSend: Task<Bool, Never>?
    /// The card to ring when a notification was tapped (Spot in Surfaces.swift).
    @State private var landed: String?
    /// Where the reply box starts on screen.
    @State private var replyTop: CGFloat = .greatestFiniteMagnitude
    @State private var column: CGFloat = 744
    /// The width of the whole pane, side chat included.
    @State private var pane: CGFloat = 752
    /// Too narrow to show the task and the side chat next to each other.
    private var tight: Bool { pane < 700 }

    private enum Panel { case side, changes }
    private var sideOpen: Bool { panel == .side }

    private var approvals: [Approval] { (store.tasks?.approvals ?? []).filter { $0.task_id == id } }
    /// An agent's question for this task is waiting for an answer.
    private var asking: Bool { store.questions.contains { $0.task_id == id } }
    private var side: [SessionMessage] { messages.filter { $0.kind == "side" } }
    /// Sent, but not with the agent yet.
    private var waiting: [SessionMessage] { messages.filter { $0.kind != "side" && ($0.state == "pending" || $0.delivering) } + outbox.map(\.message) }
    private var live: Bool { task?.isLive ?? false }
    /// An iPhone: the navigation bar carries the title and the actions. Wider, the header does.
    private var compact: Bool { sizeClass == .compact }
    private var gutter: CGFloat { compact ? 16 : 24 }

    private var latestLongAnswer: String? {
        guard let task else { return nil }
        let latest = multi.shown(blocks, task).last { block in
            if case .answer = block.kind { return true }
            return false
        }
        guard let latest, case .answer(let answer) = latest.kind, Transcript.isLong(answer.text) else { return nil }
        return latest.id
    }

    private var finishedAnswerStart: String? {
        guard compact, task?.status == "answered", task?.planned == false, task?.group == nil,
              approvals.isEmpty, waiting.isEmpty, !asking else { return nil }
        return latestLongAnswer
    }

    var body: some View {
        // Wide, the side chat is a column of its own beside the task. On an iPhone it comes up as a sheet.
        // In a window too narrow for both, it covers the task until it's closed.
        HStack(spacing: 0) {
            conversation
            if let panel, !compact, !tight {
                Rectangle().fill(Theme.rule).frame(width: 1).ignoresSafeArea()
                panelView(panel)
                    .frame(width: panel == .side ? min(380, max(320, pane * 0.4)) : min(600, max(360, pane * 0.5)))
                    .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .overlay {
            if let panel, !compact, tight {
                panelView(panel).transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .overlay(alignment: .top) {
            if let flash {
                Text(flash)
                    .font(.ui(12.5, weight: .medium))
                    .foregroundStyle(Theme.bg)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(Theme.text, in: Capsule())
                    .padding(.top, 58)
                    .transition(.opacity)
                    .allowsHitTesting(false)
            }
        }
        .clipped()
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { pane = $0 }
        .background(Theme.bg)
        .sheet(isPresented: Binding(get: { panel == .side && compact }, set: { if !$0, panel == .side { panel = nil } })) {
            SideChat(task: id, messages: side, question: $question, close: { panel = nil }, reload: { await load() })
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: Binding(get: { panel == .changes && compact }, set: { if !$0, panel == .changes { panel = nil } })) {
            ChangesPanel(task: id, stat: task?.diffStat, close: { panel = nil })
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .taskDialogs(actions, store: store, showing: .task(id), go: go)
        .insightSheets(insight, task: id, repo: task?.repo)
        // ⌘⇧C copies the whole conversation.
        .background {
            Button("Copy transcript") { copyTranscript() }
                .keyboardShortcut("c", modifiers: [.command, .shift])
                .opacity(0)
                .accessibilityHidden(true)
        }
        .onAppear { actions.changed = { await load() } }
        .navigationTitle(task?.title ?? "Task #\(id)")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if compact, let t = task {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if let stat = t.diffStat {
                        Button { toggle(.changes) } label: { Image(systemName: "plusminus") }
                            .accessibilityLabel("Changes: \(stat.adds) added, \(stat.dels) removed")
                    }
                    Button { toggle(.side) } label: {
                        HStack(spacing: 3) {
                            Image(systemName: sideOpen ? "bubble.left.fill" : "bubble.left")
                            if !side.isEmpty { Text("\(side.count)").font(.ui(.caption).weight(.semibold).monospacedDigit()) }
                        }
                    }
                    .accessibilityLabel(side.isEmpty ? "Side chat" : "Side chat, \(side.count) asked")
                    // An iPhone's bar has room for three: opening the result and retrying live in the menu.
                    Menu {
                        if let l = link(t) {
                            Link(destination: l) { Label("Open", systemImage: "arrow.up.right") }
                        }
                        if t.canRetry {
                            Button { retry(t) } label: { Label("Retry", systemImage: "arrow.clockwise") }
                        }
                        more(t)
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                    .accessibilityLabel("More")
                }
            }
        }
        #endif
        .onChange(of: approvals) { rebuild() }
        .onChange(of: feed.now) { rebuild() }
        .task(id: "\(id) \(live)") { await feed.follow(id, live: live, store: store, seen: { events.last?.id ?? 0 }, reload: { await load() }) }
        .onChange(of: asking) { rebuild() }
        .environment(\.landed, landed)
        .onReceive(Nav.shared.$spot) { spot in
            guard let spot, spot.task == id else { return }
            Task { await land(spot) }
        }
        // A running task is followed more closely than a finished one.
        .task(id: id) {
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(live ? 1.5 : 4))
            }
        }
    }

    /// What can be typed after a "/" in the reply box to do something on this screen (Commands.swift).
    private func commands(_ t: TaskItem) -> [Command] {
        var list = [Command(name: "btw", also: ["side", "sidechat"], says: "Ask in the side chat while the task carries on", icon: "bubble.left", takes: "question") { q in
            question = q
            if panel != .side { toggle(.side) }
        }]
        if t.diffStat != nil {
            list.append(Command(name: "changes", also: ["diff"], says: "Show what it changed", icon: "plusminus") { _ in if panel != .changes { toggle(.changes) } })
        }
        if t.canRetry {
            list.append(Command(name: "retry", says: "Run it again from here", icon: "arrow.clockwise") { _ in retry(t) })
        }
        list.append(Command(name: "new", also: ["clear"], says: "Start a new task", icon: "square.and.pencil", takes: "request") { text in
            if !text.isEmpty { Drafts.set([Drafts.get(Drafts.new), text].filter { !$0.isEmpty }.joined(separator: "\n\n"), for: Drafts.new) }
            go(.compose)
        })
        list.append(Command(name: "rename", says: "Name this task", icon: "pencil", takes: "name", must: true) { title in Task { await say { try await store.rename(id, to: title) } } })
        list.append(Command(name: "copy", says: "Copy the conversation", icon: "doc.on.doc") { _ in copyTranscript() })
        list.append(Command(name: "archive", says: "Put it away, or back in the list", icon: "archivebox") { _ in
            Task { if await say({ try await store.archive(id, !t.archived) }) { note(t.archived ? "Back in the list" : "Archived") } }
        })
        return list + Command.panes(go)
    }

    private func toggle(_ which: Panel) {
        withAnimation(still ? nil : .easeOut(duration: 0.2)) { panel = panel == which ? nil : which }
    }

    @ViewBuilder private func panelView(_ which: Panel) -> some View {
        switch which {
        case .side: SideChat(task: id, messages: side, question: $question, close: { toggle(.side) }, reload: { await load() })
        case .changes: ChangesPanel(task: id, stat: task?.diffStat, close: { toggle(.changes) })
        }
    }

    /// The header menu's items: the transcript to copy or share, then what can be done to the task.
    @ViewBuilder private func more(_ t: TaskItem) -> some View {
        if let answer = latestLongAnswer {
            Button { scrollTranscript(to: answer, anchor: .top) } label: { Label("Read latest answer", systemImage: "text.alignleft") }
        }
        Button { copyTranscript() } label: { Label("Copy transcript", systemImage: "doc.on.doc") }
        ShareLink(item: TranscriptFile(task: id, title: t.title, text: { try await transcript() }), preview: SharePreview(t.title)) {
            Label("Share…", systemImage: "square.and.arrow.up")
        }
        InsightMenuItems(panel: insight, task: t)
        Divider()
        TaskMenuItems(task: t) { actions.run($0, t, store: store, go: go) }
    }

    /// The conversation as markdown: the daemon's export, or one made here from what is on screen.
    private func transcript() async throws -> String {
        if let text = try? await store.export(id), !text.isEmpty { return text }
        guard let t = task else { throw APIError(message: "The task hasn't loaded yet.") }
        return Transcript.markdown(t, blocks: blocks) { Names.vendor($0, store.state) }
    }

    private func copyTranscript() {
        Task {
            guard let text = try? await transcript() else { return }
            Clipboard.copy(transcript: text)
            note("Transcript copied")
        }
    }

    /// A word at the top of the pane for a moment.
    private func note(_ text: String) {
        withAnimation(still ? nil : .easeOut(duration: 0.15)) { flash = text }
        Task {
            try? await Task.sleep(for: .seconds(1.6))
            withAnimation(still ? nil : .easeOut(duration: 0.2)) { if flash == text { flash = nil } }
        }
    }

    private var conversation: some View {
        Group {
            if ready {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if let t = task {
                            MultiChildNote(task: t, go: go)
                            ForEach(multi.shown(blocks, t)) { b in
                                view(b, t).id(b.id).transition(.asymmetric(insertion: .opacity.combined(with: .offset(y: 5)), removal: .identity))
                            }
                            MultiCard(task: t, go: go)
                            ForEach(waiting) { waitingView($0, t) }
                            // How far the end of the transcript sits below the top of the reply box, measured on
                            // screen so it holds whatever the scroll view makes of its insets.
                            Color.clear.frame(height: 1).id("end")
                                .onGeometryChange(for: Int.self) { g in
                                    let gap = g.frame(in: .global).maxY - replyTop
                                    return gap > 240 ? 2 : gap > 80 ? 1 : 0
                                } action: { away = $0 }
                        }
                    }
                    .scrollTargetLayout()
                    .frame(maxWidth: Theme.column, alignment: .leading)
                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { column = $0 }
                    .padding(.horizontal, gutter)
                    .padding(.top, 18)
                    .padding(.bottom, 14)
                    .frame(maxWidth: .infinity)
                }
                .scrollPosition($transcriptPosition)
                .onScrollGeometryChange(for: TranscriptOffset.self) { geometry in
                    let gap = geometry.contentSize.height + geometry.contentInsets.bottom - geometry.contentOffset.y - geometry.containerSize.height
                    return gap <= 1 ? .end : .offset(max(0, geometry.contentOffset.y + geometry.contentInsets.top))
                } action: { _, offset in
                    Self.transcriptOffsets[store.server, default: [:]][id] = offset
                }
                .scrollDismissesKeyboard(.interactively)
            } else if let problem {
                Text(problem).foregroundStyle(Theme.bad)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top).padding(.top, 18)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top).padding(.top, 60)
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if let t = task { header(t) }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let t = task {
                ReplyBox(task: t, returned: $returned, todos: todos, screen: commands(t), beside: panel != nil, note: { note($0) }, problem: sayProblem, run: { await say($0) }, post: { await post($0, how: $1, mode: $2, files: $3) })
                    .overlay(alignment: .top) { jump }
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY.rounded() } action: { replyTop = $0 }
            }
        }
    }

    private func scrollTranscript(to target: String? = nil, anchor: UnitPoint = .bottom) {
        withAnimation(still ? nil : .easeOut(duration: 0.24)) {
            if let target { transcriptPosition.scrollTo(id: target, anchor: anchor) }
            else { transcriptPosition.scrollTo(edge: .bottom) }
        }
    }

    // MARK: The header

    @ViewBuilder private func header(_ t: TaskItem) -> some View {
        HStack(alignment: compact ? .center : .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                if !compact {
                    Text(t.title).font(.ui(14.5, weight: .semibold)).lineLimit(1).truncationMode(.tail).titleBarWords().help(t.title)
                }
                if compact {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 7) {
                            StatusPill(text: Names.status[t.status] ?? t.status, color: Tint.task(t), live: t.isLive && t.status != "queued")
                            if let v = t.vendor {
                                HStack(spacing: 4) {
                                    Circle().fill(Tint.vendor(v)).frame(width: 6, height: 6)
                                    Text(Names.vendor(v, store.state)).font(.ui(12, weight: .medium)).foregroundStyle(Theme.text)
                                    if let m = t.model, !m.isEmpty {
                                        Text(m).font(.ui(11, design: .monospaced)).foregroundStyle(Theme.muted)
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3.5)
                                .background(Theme.surface, in: Capsule())
                                .overlay(Capsule().strokeBorder(Theme.rule, lineWidth: 0.75))
                            }
                            if t.place != "no repo" {
                                HStack(spacing: 4) {
                                    Image(systemName: "folder").font(.ui(10))
                                    Text(t.shortPlace)
                                }
                                .font(.ui(12))
                                .foregroundStyle(Theme.muted)
                            }
                            AutomationMark(task: t.id)
                            InsightSharedMark(panel: insight)
                        }
                    }
                } else {
                    HStack(spacing: 6) {
                        Lamp(color: Tint.task(t), live: t.isLive && t.status != "queued")
                        Text(sub(t)).lineLimit(1).truncationMode(.tail).titleBarWords()
                        AutomationMark(task: t.id)
                        InsightSharedMark(panel: insight)
                    }
                    .font(.ui(12))
                    .foregroundStyle(Theme.muted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !compact {
                HStack(spacing: 2) {
                    // Open, the changes have their own close button.
                    if let stat = t.diffStat, panel != .changes {
                        Button { toggle(.changes) } label: {
                            HStack(spacing: 7) {
                                ghost("plusminus", "Changes")
                                DiffCount(adds: stat.adds, dels: stat.dels, size: 11.5)
                            }
                        }
                        .buttonStyle(GhostButton())
                        .help("What this task changed: \(stat.files) file\(stat.files == 1 ? "" : "s")")
                    }
                    if let l = link(t) {
                        Link(destination: l) { ghost("arrow.up.right", "Open") }.buttonStyle(GhostButton())
                    }
                    if t.canRetry {
                        Button { retry(t) } label: { ghost("arrow.clockwise", "Retry") }.buttonStyle(GhostButton())
                    }
                    // Open, the side chat has its own close button.
                    if !sideOpen { Button { toggle(.side) } label: {
                        HStack(spacing: 6) {
                            ghost("bubble.left", "Side chat")
                            if !side.isEmpty {
                                Text("\(side.count)")
                                    .font(.ui(11, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(Theme.text)
                                    .padding(.horizontal, 4)
                                    .frame(minWidth: 16, minHeight: 16)
                                    .background(Theme.text.opacity(0.1), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            }
                        }
                    }
                    .buttonStyle(GhostButton())
                    .help("Ask about this task without interrupting it") }
                    GhostMenu(icon: "ellipsis", label: "More") { more(t) }
                }
            }
        }
        // Across the whole pane, title on the left and actions on the right, as a window's toolbar sits; the
        // conversation under it keeps its reading width.
        .padding(.leading, gutter)
        .padding(.trailing, compact ? gutter : 14)
        .padding(.top, compact ? 8 : 12)
        .padding(.bottom, compact ? 9 : 10)
        .frame(maxWidth: .infinity)
        .actsAsTitleBar()
        .background(.ultraThinMaterial)
        .overlay(alignment: .bottom) {
            Rectangle().fill(Theme.ruleSoft).frame(height: 1)
        }
    }

    private func ghost(_ icon: String, _ text: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: icon).font(.ui(11, weight: .medium))
            Text(text)
        }
    }

    /// "Running · Codex gpt-x · 12m · 48k tokens · sites/website · mini · sb/12 · plan only · uses Gmail · #12"
    private func sub(_ t: TaskItem) -> AttributedString {
        var out = AttributedString(Names.status[t.status] ?? t.status)
        out.swiftUI.foregroundColor = Theme.text
        out.swiftUI.font = .ui(12, weight: .medium)
        var dot = AttributedString(" · ")
        dot.swiftUI.foregroundColor = Theme.muted.opacity(0.5)
        if let v = t.vendor {
            var model = AttributedString(t.model.map { " " + $0 } ?? "")
            model.swiftUI.font = .ui(11, design: .monospaced)
            out += dot + AttributedString(Names.vendor(v, store.state)) + model
        }
        // What it has used so far: "12m · 48k tokens · $0.12".
        var bits = (t.effort.map { ["\($0) effort"] } ?? []) + (t.usage?.bits ?? [])
        bits.append(t.place)
        if let h = t.status == "queued" ? t.hostPin ?? t.host : t.host { bits.append(h) }
        if let b = t.branch { bits.append(b) }
        if t.mode != "auto" { bits.append(Modes.name[t.mode] ?? t.mode) }
        if !t.tools.isEmpty { bits.append("uses " + t.tools.map(Connectors.short).joined(separator: ", ")) }
        bits.append("#\(t.id)")
        for bit in bits { out += dot + InsightPanel.piece(bit, repo: t.repo) }
        return out
    }

    // MARK: The conversation

    private func waitingView(_ m: SessionMessage, _ t: TaskItem) -> some View {
        let key = "q\(m.id)", long = Transcript.isLong(m.text)
        return WaitingBubble(message: m, task: t, copy: {
            Clipboard.copy(m.text)
            note("Copied")
        }, takeBack: {
            var ok = false
            guard await say({ ok = try await store.unqueue(task: id, message: m.id) }) else { return }
            if ok { returned = m } else { note("Too late to take back: the agent already has it") }
        }, sendNow: {
            var ok = true
            await say { ok = try await store.hurry(task: id, message: m.id) }
            if !ok { note("The agent already has it") }
        }) {
            Bubble(text: m.text, width: column * 0.82, files: m.attachments, shut: long ? !opened.contains(key) : nil, copies: true) { flip(key) }
        }
        .padding(.top, 12)
    }

    @ViewBuilder private func view(_ b: Block, _ t: TaskItem) -> some View {
        switch b.kind {
        case .you(let text, let long, let files):
            Bubble(text: text, width: column * 0.82, files: files, shut: long ? !opened.contains(b.id) : nil) { flip(b.id) }
                .linkChips(task: id, text: text, stamp: events.count, width: column * 0.82)
                .padding(.top, b.id == "p" ? 0 : 12)
        case .process(let process):
            ProcessRow(process: process, open: opened.contains(b.id), toggle: { flip(b.id) }) {
                ForEach(process.parts) { part($0) }
            }
        case .answer(let answer):
            AnswerView(answer: answer, outcome: Tint.task(t))
        case .shown(let text, let files):
            ShownPictures(text: text, files: files)
        case .work, .said, .problem, .asked:
            part(b)
        case .approval(let approval):
            ApprovalCard(approval: approval)
        case .next:
            HStack(spacing: 12) {
                Text("That's the plan. Nothing has been changed yet.")
                    .font(.ui(13.5))
                    .foregroundStyle(Theme.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                // The same session carries the plan out, in the default mode.
                Button("Go ahead") { Task { await say { try await store.message(task: id, text: "Go ahead with the plan.", mode: "smart") } } }
                    .buttonStyle(InkButton())
            }
        }
    }

    /// What a process holds: steps, things said along the way, errors, and questions already answered.
    @ViewBuilder private func part(_ b: Block) -> some View {
        switch b.kind {
        case .work(let work):
            WorkRow(work: work, open: opened.contains(b.id)) { flip(b.id) }
        case .said(let text, let title):
            VStack(alignment: .leading, spacing: 4) {
                if !title.isEmpty { Text(title).font(.ui(13, weight: .medium)) }
                Markdown(text: text, quiet: true).equatable()
            }
        case .problem(let text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "exclamationmark.triangle").font(.ui(12))
                Text(text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
            .font(.ui(14))
            .foregroundStyle(Theme.bad)
        case .asked(let text):
            QAPair(text: text)
        default:
            EmptyView()
        }
    }

    /// Back to the latest, offered once the transcript is scrolled well away from its end.
    private var jump: some View {
        Button { scrollTranscript() } label: {
            Image(systemName: "arrow.down")
                .font(.ui(11, weight: .semibold))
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

    /// Send a message. It is in the conversation from the first moment; false when it didn't get through.
    private func post(_ text: String, how: String, mode: String?, files: [Attachment]) async -> Bool {
        sends += 1
        let key = -sends
        outbox.append((SessionMessage(sending: key, task: id, kind: how, text: text.isEmpty ? "See the attached." : text, attachments: files), false))
        scrollTranscript()
        let before = lastSend
        let job = Task { @MainActor in
            _ = await before?.value
            let ok = await say {
                try await store.message(task: id, text: text, how: how, mode: mode, attachments: files.map(\.id))
                if let i = outbox.firstIndex(where: { $0.message.id == key }) { outbox[i].there = true }
            }
            if !ok { outbox.removeAll { $0.message.id == key } }
            return ok
        }
        lastSend = job
        return await job.value
    }

    private func link(_ t: TaskItem) -> URL? {
        guard let u = t.url, u.hasPrefix("http") else { return nil }
        return URL(string: u)
    }

    private func load() async {
        do {
            let there = outbox.filter(\.there).map(\.message.id) // the daemon had these before this was asked, so its answer covers them
            let d = try await store.detail(id, after: events.last?.id ?? 0)
            let seen = events.last?.id ?? 0
            events.append(contentsOf: d.events.filter { $0.id > seen })
            let wasLive = live
            task = d.task
            messages = d.messages
            outbox.removeAll { there.contains($0.message.id) }
            if todos != d.todos { todos = d.todos }
            problem = nil
            rebuild(wasLive: wasLive)
        } catch {
            if task == nil { problem = error.localizedDescription }
        }
    }

    /// Opened from a notification, a widget or a link: go to what waits for an answer, or to the latest message,
    /// wherever this conversation had been scrolled to and whatever was open over it.
    private func land(_ spot: Spot) async {
        if Nav.shared.spot == spot { Nav.shared.spot = nil }
        panel = nil
        // The notification can be ahead of the last poll.
        await store.refresh()
        await load()
        rebuild()
        let questions = store.questions.filter { $0.task_id == id }
        // One that was answered meanwhile isn't there any more; another may be waiting.
        let approval = approvals.first { $0.id == spot.approval } ?? (spot.question == nil ? approvals.first : nil)
        let question = questions.first { $0.id == spot.question } ?? questions.first
        let card = approval.map { "a\($0.id)" } ?? question.map { "q\($0.id)" }
        // A question sits above the reply box, always in view; an approval is in the transcript.
        if let approval {
            scrollTranscript(to: "a\(approval.id)", anchor: .center)
        } else if card == nil, let answer = finishedAnswerStart {
            scrollTranscript(to: answer, anchor: .top)
        } else {
            scrollTranscript()
        }
        landed = card
        try? await Task.sleep(for: .seconds(1.8))
        if landed == card { landed = nil }
    }

    /// Draw the conversation again if it changed. New blocks ease in once the first load is on screen, and the
    /// transcript follows them unless it has been scrolled away from its end.
    private func rebuild(wasLive: Bool = false) {
        guard let t = task else { return }
        let next = Transcript.blocks(t, events: feed.log(events, task: t), approvals: approvals, asking: asking, thinking: feed.now.thinking, ident: feed.ident) { Names.vendor($0, store.state) }
        guard next != blocks else { return }
        let follow = (live || wasLive) && away == 0
        // A message that only grew (it is being written) is not a new block: nothing eases in.
        let grew = next.map(\.id) == blocks.map(\.id)
        withAnimation(ready && !still && !grew ? .timingCurve(0.2, 0.8, 0.2, 1, duration: 0.24) : nil) { blocks = next }
        if !ready {
            switch Self.transcriptOffsets[store.server]?[id] {
            case .end: transcriptPosition.scrollTo(edge: .bottom)
            case .offset(let y): transcriptPosition.scrollTo(y: y)
            case nil:
                if let answer = finishedAnswerStart { transcriptPosition.scrollTo(id: answer, anchor: .top) }
            }
            ready = true
        } else if follow {
            scrollTranscript()
        }
    }
}
