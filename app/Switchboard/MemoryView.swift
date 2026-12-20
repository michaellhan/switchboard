import SwiftUI

/// What agents are told when a task starts: short notes per project, and a set that holds everywhere. Agents add
/// to them when they finish a task; here they can be read, changed, pinned, turned off, deleted and added to.
/// A pane of the main window, or a sheet over a task (then `close` and `leave` are set).
struct MemoryView: View {
    @EnvironmentObject var store: Store
    @Environment(\.horizontalSizeClass) private var width
    /// The project shown; nil is the overview.
    @State private var current: String?
    @State private var data: MemoryResp?
    @State private var problem: String?
    @State private var editing: Int?
    @State private var draft = ""
    @State private var deleting: MemoryNote?
    /// In a sheet: closes it.
    let close: (() -> Void)?
    /// In a sheet: closes it and opens a pane of the main window.
    let leave: ((Route) -> Void)?

    init(repo: String?, close: (() -> Void)? = nil, leave: ((Route) -> Void)? = nil) {
        _current = State(initialValue: repo)
        self.close = close
        self.leave = leave
    }

    private var compact: Bool { width == .compact }
    private var now: Double { store.tasks?.now ?? Date().timeIntervalSince1970 }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: compact ? 18 : 24) {
                VStack(alignment: .leading, spacing: 8) {
                    if !compact || close != nil || current != nil {
                        HStack(spacing: 10) {
                            if !compact || close != nil {
                                Text(current ?? "Memory").font(.ui(.title2).weight(.semibold)).lineLimit(1).truncationMode(.middle)
                            }
                            Spacer(minLength: 8)
                            if current != nil {
                                Button("All memory") { show(nil) }.buttonStyle(QuietButton())
                            }
                            if let close {
                                Button("Done", action: close).buttonStyle(InkButton()).keyboardShortcut(.cancelAction)
                            }
                        }
                    }
                    Text("Short notes that agents are given when a task starts, so they already know what earlier tasks learned. When an agent finishes a task it may add up to three. They are background for the agent, not orders: what you ask for in the task always wins.")
                        .font(.ui(.caption))
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let problem {
                    Text(problem).font(.ui(.callout)).foregroundStyle(Theme.bad).fixedSize(horizontal: false, vertical: true)
                }
                if let m = data {
                    if let repo = current { project(repo, m) } else { overview(m) }
                } else if problem == nil {
                    ProgressView()
                }
            }
            .frame(maxWidth: 640, alignment: .leading)
            .padding(.horizontal, compact ? 16 : 24)
            .padding(.vertical, compact ? 14 : 24)
            .frame(maxWidth: .infinity)
        }
        .background(Theme.bg)
        .refreshable { await load() }
        .navigationTitle(current ?? "Memory")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .task(id: current) { await load() }
        .confirmationDialog("Delete this note?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), titleVisibility: .visible) {
            Button("Delete", role: .destructive) {
                if let n = deleting { act { try await store.deleteNote(n.id) } }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Agents will no longer be told it.")
        }
    }

    // MARK: The two pages

    @ViewBuilder private func overview(_ m: MemoryResp) -> some View {
        section("Everywhere") {
            list(m.global, empty: "No notes yet. A note here is given to every task, whatever the project.")
            AddNote(repo: "") { await load() }
        }
        section("Projects") {
            let have = Dictionary(uniqueKeysWithValues: (m.projects ?? []).map { ($0.repo, $0) })
            let known = Set(have.keys).union(store.tasks?.repos ?? []).filter { !$0.isEmpty }.sorted()
            if known.isEmpty {
                quiet("No projects yet.")
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(known.enumerated()), id: \.element) { i, repo in
                        if i > 0 { Rectangle().fill(Theme.rule).frame(height: 1) }
                        Button { show(repo) } label: {
                            HStack(spacing: 8) {
                                Text(repo).font(.ui(.callout).weight(.medium)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                                Spacer(minLength: 8)
                                Text(count(have[repo])).font(.ui(.caption)).foregroundStyle(Theme.muted)
                                Image(systemName: "chevron.right").font(.ui(10, weight: .semibold)).foregroundStyle(Theme.faint)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 11)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .card(padding: 0)
            }
        }
    }

    @ViewBuilder private func project(_ repo: String, _ m: MemoryResp) -> some View {
        let notes = m.notes ?? []
        let active = notes.filter { !$0.disabled }.count
        section("What agents are told about this project" + (active > 0 ? " · \(active) of \(m.cap)" : "")) {
            list(notes, empty: "No notes yet. Agents add up to three when they finish a task here, and you can write your own.")
            AddNote(repo: repo) { await load() }
            if active >= m.cap {
                quiet("A project keeps \(m.cap) notes in use. When a new one arrives, the one that has gone longest without coming up again drops off. Pinned notes stay.")
            }
        }
        section("Told to every task, whatever the project") {
            list(m.global, empty: "Nothing yet.")
        }
    }

    private func count(_ p: MemoryProject?) -> String {
        guard let p, p.notes > 0 else { return "No notes" }
        let off = p.notes - p.active
        return "\(p.active) note\(p.active == 1 ? "" : "s")" + (off > 0 ? ", \(off) turned off" : "")
    }

    private func section<V: View>(_ title: String, @ViewBuilder content: () -> V) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(title)
            content()
        }
    }

    private func quiet(_ text: String) -> some View {
        Text(text).font(.ui(.callout)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 2)
    }

    // MARK: Notes

    @ViewBuilder private func list(_ notes: [MemoryNote], empty: String) -> some View {
        if notes.isEmpty {
            quiet(empty)
        } else {
            VStack(spacing: 0) {
                ForEach(notes) { n in
                    if n.id != notes.first?.id { Rectangle().fill(Theme.rule).frame(height: 1) }
                    row(n)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.leading, 14)
                        .padding(.trailing, 6)
                        .padding(.vertical, 10)
                }
            }
            .card(padding: 0)
        }
    }

    @ViewBuilder private func row(_ n: MemoryNote) -> some View {
        if editing == n.id {
            VStack(alignment: .trailing, spacing: 8) {
                TextField("Note", text: $draft, axis: .vertical).lineLimit(2...6).noteField().newlineKeys()
                HStack(spacing: 8) {
                    Button("Cancel") { editing = nil }.buttonStyle(QuietButton())
                    Button("Save") {
                        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                        editing = nil
                        act { try await store.changeNote(n.id, ["text": text]) }
                    }
                    .buttonStyle(InkButton())
                    .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(.trailing, 8)
        } else {
            HStack(alignment: .top, spacing: 6) {
                VStack(alignment: .leading, spacing: 5) {
                    Text(n.text)
                        .font(.ui(.callout))
                        .foregroundStyle(n.disabled ? Theme.faint : Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                    HStack(spacing: 6) {
                        if n.pinned {
                            Text("PINNED")
                                .font(.ui(9.5, weight: .semibold, design: .monospaced))
                                .tracking(0.6)
                                .foregroundStyle(Theme.muted)
                                .padding(.horizontal, 4)
                                .padding(.vertical, 1)
                                .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).stroke(Theme.rule))
                        }
                        source(n)
                        Text("· " + (n.disabled ? "turned off, agents are not told" : When.ago(n.updatedAt, now: now)))
                            .lineLimit(1)
                            .layoutPriority(1)
                    }
                    .font(.ui(.caption))
                    .foregroundStyle(Theme.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                GhostMenu(icon: "ellipsis", label: "Change this note") {
                    Button { act { try await store.changeNote(n.id, ["pinned": !n.pinned]) } } label: {
                        Label(n.pinned ? "Unpin" : "Pin", systemImage: n.pinned ? "pin.slash" : "pin")
                    }
                    Button { act { try await store.changeNote(n.id, ["disabled": !n.disabled]) } } label: {
                        Label(n.disabled ? "Turn on" : "Turn off", systemImage: n.disabled ? "eye" : "eye.slash")
                    }
                    Button { draft = n.text; editing = n.id } label: { Label("Edit", systemImage: "pencil") }
                    Divider()
                    Button(role: .destructive) { deleting = n } label: { Label("Delete…", systemImage: "trash") }
                }
            }
        }
    }

    /// Where a note came from: the task that left it, or you.
    @ViewBuilder private func source(_ n: MemoryNote) -> some View {
        if let id = n.sourceTask {
            if let title = n.sourceTitle {
                let label = Text("From task #\(id): \(title)").underline(color: Theme.rule).lineLimit(1).truncationMode(.tail)
                if let leave {
                    Button { leave(.task(id)) } label: { label }.buttonStyle(.plain)
                } else {
                    RouteLink(route: .task(id)) { label }.buttonStyle(.plain)
                }
            } else {
                Text("From task #\(id) (deleted since)").lineLimit(1)
            }
        } else {
            Text("Written by you").lineLimit(1)
        }
    }

    // MARK: Doing things

    private func show(_ repo: String?) {
        editing = nil
        problem = nil
        data = nil
        current = repo
    }

    private func load() async {
        let want = current
        do {
            let m = try await store.memory(want)
            guard want == current else { return }
            data = m
            problem = nil
        } catch {
            if want == current { problem = error.localizedDescription }
        }
    }

    /// Makes a change, then reads the notes again.
    private func act(_ work: @escaping () async throws -> Void) {
        Task {
            do { try await work(); problem = nil } catch { problem = error.localizedDescription }
            await load()
        }
    }
}

/// The box a new note is written in.
private struct AddNote: View {
    @EnvironmentObject var store: Store
    let repo: String
    let added: () async -> Void
    @State private var text = ""
    @State private var pin = false
    @State private var busy = false
    @State private var say: String?

    private var clean: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField(repo.isEmpty
                ? "Add a note that holds for every project: how you like things done"
                : "Add a note about this project: how it builds or deploys, a rule to follow, something to avoid",
                text: $text, axis: .vertical)
                .lineLimit(2...5)
                .noteField()
                .newlineKeys()
            HStack(spacing: 10) {
                Toggle(isOn: $pin) { Text("Pin it").font(.ui(.callout)) }
                    #if os(macOS)
                    .toggleStyle(.checkbox)
                    #else
                    .tint(Theme.text)
                    .fixedSize()
                    #endif
                Spacer(minLength: 8)
                Button(busy ? "Adding…" : "Add a note") { add() }
                    .buttonStyle(InkButton())
                    .disabled(clean.isEmpty || busy)
            }
            Text(say ?? "Pinned notes are told first and never drop off.")
                .font(.ui(.caption))
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.top, 2)
    }

    private func add() {
        busy = true
        Task {
            do {
                let new = try await store.addNote(repo: repo, text: String(clean.prefix(500)), pinned: pin)
                say = new ? nil : "A note already says that."
                text = ""
                pin = false
                await added()
            } catch {
                say = error.localizedDescription
            }
            busy = false
        }
    }
}

private extension View {
    func noteField() -> some View {
        self.textFieldStyle(.plain)
            .font(.ui(.callout))
            .padding(.horizontal, 10)
            .padding(.vertical, 9)
            .background(Theme.inset, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Theme.rule))
    }
}
