import SwiftUI

// Usage history, a public read-only page of one conversation, and project memory (the daemon side is
// src/features/insight.ts; the dashboard's is web/insight.js). This file holds what the three share: the pages
// they add to the main pane, what the server answers, and the few places the rest of the app reaches them from.
// The screens are in UsageView.swift, MemoryView.swift and ShareSheet.swift.

/// The pages this adds to the main pane.
enum InsightPage: Hashable {
    case usage
    /// A project's notes. Nil is the overview: the notes for every project, and the list of projects.
    case memory(String?)
}

struct InsightPane: View {
    let page: InsightPage

    var body: some View {
        switch page {
        case .usage: UsageView()
        case .memory(let repo): MemoryView(repo: repo).id(repo ?? "")
        }
    }
}

// MARK: Getting to a pane from anywhere

/// Opens a pane of the main window. RootView puts its own `go` here, so a view deep inside a pane can use it.
struct OpenRoute {
    var go: (Route) -> Void = { _ in }
    func callAsFunction(_ r: Route) { go(r) }
}

private struct OpenRouteKey: EnvironmentKey {
    static let defaultValue = OpenRoute()
}

extension EnvironmentValues {
    var openRoute: OpenRoute {
        get { self[OpenRouteKey.self] }
        set { self[OpenRouteKey.self] = newValue }
    }
}

/// Something to press that opens a pane. On an iPhone it is pushed, so Back returns to where it was pressed.
struct RouteLink<Label: View>: View {
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.openRoute) private var open
    let route: Route
    @ViewBuilder let label: () -> Label

    var body: some View {
        if width == .compact {
            NavigationLink(value: route, label: label)
        } else {
            Button { open(route) } label: { label() }
        }
    }
}

// MARK: What the server answers

/// Counts for the whole range, one agent or one project.
struct UsageSums: Decodable, Identifiable {
    let vendor: String?
    let name: String?
    let repo: String?
    let tasks: Int
    let ok: Int
    let bad: Int
    let rate: Double?
    let medianSecs: Double?
    let secs: Double
    let tokensIn: Double
    let tokensOut: Double
    let usd: Double
    let reviews: Int?

    var id: String { vendor ?? repo ?? "" }
    var tokens: Double { tokensIn + tokensOut }
}

struct UsageDay: Decodable, Identifiable {
    let day: String
    let tasks: [String: Double]
    let secs: [String: Double]
    var id: String { day }
}

struct UsageBest: Decodable, Identifiable {
    struct Row: Decodable, Identifiable {
        let vendor: String
        let name: String
        let n: Int
        let ok: Int
        let rate: Double?
        let medianSecs: Double?
        let thin: Bool
        var id: String { vendor }
    }

    let kind: String
    let name: String
    let rows: [Row]
    var id: String { kind }
}

struct UsageResp: Decodable {
    struct Unsplit: Decodable {
        let secs: Double
        let tokensIn: Double
        let tokensOut: Double
    }

    struct Takeaway: Decodable, Identifiable {
        let kind: String
        let type: String
        let text: String
        var id: String { kind + type + text }
    }

    let days: Int
    let since: Double?
    let totals: UsageSums
    let daily: [UsageDay]
    let vendors: [UsageSums]
    let unsplit: Unsplit
    let projects: [UsageSums]
    let best: [UsageBest]
    let takeaways: [Takeaway]
}

/// A conversation's public page.
struct SharedPage: Decodable, Identifiable, Hashable {
    /// Nil when the task it was made from has been deleted.
    let task: Int?
    let slug: String
    let url: String?
    let at: Double?
    let bytes: Double?
    let dryRun: Bool?
    let title: String?
    /// After publishing or taking down: what the server has to say about it.
    let note: String?

    var id: String { slug }
    /// Test mode: the page was written to a folder and is not on the web.
    var test: Bool { dryRun ?? false }
    var link: URL? { test ? nil : url.flatMap(URL.init(string:)) }
}

struct ShareDraft: Decodable {
    let html: String
    let hash: String
    let bytes: Double
    let notes: [String]
    let dryRun: Bool
    let place: String
    let shared: SharedPage?
    /// The public page already says exactly this.
    let same: Bool

    enum CodingKeys: String, CodingKey { case html, hash, bytes, notes, dryRun, place = "where", shared, same }
}

struct SharesResp: Decodable {
    let shares: [SharedPage]
    let dryRun: Bool
}

private struct ShareState: Decodable { let shared: SharedPage? }
private struct ShareGone: Decodable { let note: String? }

struct MemoryNote: Decodable, Identifiable, Hashable {
    let id: Int
    let repo: String
    let text: String
    let sourceTask: Int?
    /// The title of the task it came from; nil when that task has been deleted.
    let sourceTitle: String?
    let updatedAt: Double
    let pinned: Bool
    let disabled: Bool
}

struct MemoryProject: Decodable, Identifiable {
    let repo: String
    let notes: Int
    let active: Int
    var id: String { repo }
}

struct MemoryResp: Decodable {
    let cap: Int
    /// For one project: its notes.
    let notes: [MemoryNote]?
    /// For the overview: the projects that have notes.
    let projects: [MemoryProject]?
    /// The notes given to every task.
    let global: [MemoryNote]
}

private struct NoteAdded: Decodable { let added: Bool }
private struct Done: Decodable {}

extension Store {
    func usage(days: Int) async throws -> UsageResp { try await request("/api/insight/usage?days=\(days)") }

    func shared(_ task: Int) async throws -> SharedPage? {
        let r: ShareState = try await request("/api/tasks/\(task)/share")
        return r.shared
    }

    /// The page as it would be published. Nothing is public until `publish` is called with its hash.
    func shareDraft(_ task: Int) async throws -> ShareDraft {
        try await request("/api/tasks/\(task)/share", method: "POST", body: [:])
    }

    func publish(_ task: Int, hash: String) async throws -> SharedPage {
        try await patient("/api/tasks/\(task)/share", body: ["confirm": true, "hash": hash])
    }

    /// Takes a page down. Answers what the server says about it, if anything.
    func unshare(_ slug: String) async throws -> String? {
        let r: ShareGone = try await patient("/api/shares/\(slug)/unshare", body: [:])
        return r.note
    }

    func shares() async throws -> SharesResp { try await request("/api/shares") }

    /// A project's notes, or with nil the overview.
    func memory(_ repo: String?) async throws -> MemoryResp {
        guard let repo else { return try await request("/api/memory") }
        var c = URLComponents()
        c.queryItems = [URLQueryItem(name: "repo", value: repo)]
        return try await request("/api/memory?" + (c.percentEncodedQuery ?? "repo="))
    }

    /// False when a note already said it.
    func addNote(repo: String, text: String, pinned: Bool) async throws -> Bool {
        let r: NoteAdded = try await request("/api/memory", method: "POST", body: ["repo": repo, "text": text, "pinned": pinned])
        return r.added
    }

    func changeNote(_ id: Int, _ change: [String: Any]) async throws {
        let _: Done = try await request("/api/memory/\(id)", method: "POST", body: change)
    }

    func deleteNote(_ id: Int) async throws {
        let _: Done = try await request("/api/memory/\(id)/delete", method: "POST", body: [:])
    }

    /// A call that may take a while: publishing or taking down a page can mean fetching the site first.
    private func patient<T: Decodable>(_ path: String, body: [String: Any]) async throws -> T {
        let data = try await call(path, method: "POST", body: try JSONSerialization.data(withJSONObject: body), type: "application/json", timeout: 180)
        return try JSONDecoder().decode(T.self, from: data)
    }
}

// MARK: In a task's header

/// What a task's header knows about sharing and memory: whether the conversation has a public page, and which
/// sheet is up. One per task view.
@MainActor
final class InsightPanel: ObservableObject {
    @Published var shared: SharedPage?
    @Published var sharing = false
    /// The project whose notes are shown in a sheet.
    @Published var memory: String?

    /// What a press on the project's name in the header opens.
    static let memoryLink = URL(string: "sb-memory://project")!

    func load(_ task: Int, store: Store) async {
        // A failed read leaves the marker as it was.
        do { shared = try await store.shared(task) } catch {}
    }

    /// A piece of the header's line; the project's name opens that project's memory.
    static func piece(_ text: String, repo: String) -> AttributedString {
        var s = AttributedString(text)
        if !repo.isEmpty, text == repo { s.link = memoryLink }
        return s
    }
}

/// The header menu's items: a public page of the conversation, and what agents are told about the project.
struct InsightMenuItems: View {
    @ObservedObject var panel: InsightPanel
    let task: TaskItem

    var body: some View {
        Button { panel.sharing = true } label: {
            Label(panel.shared == nil ? "Share a public link…" : "Shared page…", systemImage: "link")
        }
        if !task.repo.isEmpty {
            Button { panel.memory = task.repo } label: { Label("Project memory", systemImage: "book.closed") }
        }
    }
}

/// "Shared" beside a task's status while its conversation has a public page.
struct InsightSharedMark: View {
    @ObservedObject var panel: InsightPanel

    var body: some View {
        if let s = panel.shared {
            Button { panel.sharing = true } label: {
                Text(s.test ? "Shared (test)" : "Shared")
                    .font(.ui(11, weight: .semibold))
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Theme.text.opacity(0.08), in: Capsule())
                    .roomToTap()
            }
            .buttonStyle(.plain)
            .fixedSize()
            .help("This conversation has a public page")
            .accessibilityLabel("Shared. Opens the public page's link and Unshare.")
        }
    }
}

extension View {
    /// The Share and Memory sheets of a task view, and the press on the project's name that opens memory.
    func insightSheets(_ panel: InsightPanel, task: Int, repo: String?) -> some View {
        modifier(InsightSheets(panel: panel, task: task, repo: repo ?? ""))
    }

    /// A sheet's size on a Mac, where a sheet is as small as what is in it.
    func sheetSize(width: CGFloat, height: CGFloat) -> some View {
        #if os(macOS)
        frame(minWidth: min(width, 520), idealWidth: width, minHeight: min(height, 420), idealHeight: height)
        #else
        self
        #endif
    }
}

private struct InsightSheets: ViewModifier {
    @EnvironmentObject var store: Store
    @Environment(\.openRoute) private var open
    @ObservedObject var panel: InsightPanel
    let task: Int
    let repo: String

    func body(content: Content) -> some View {
        content
            .environment(\.openURL, OpenURLAction { url in
                guard url == InsightPanel.memoryLink else { return .systemAction }
                if !repo.isEmpty { panel.memory = repo }
                return .handled
            })
            .sheet(isPresented: $panel.sharing) {
                ShareSheet(task: task, panel: panel)
                    .sheetSize(width: 760, height: 720)
                    .presentationDetents([.large])
                    .presentationDragIndicator(.visible)
            }
            .sheet(isPresented: Binding(get: { panel.memory != nil }, set: { if !$0 { panel.memory = nil } })) {
                // The sheet has no way to push a pane: opening one closes it first.
                MemoryView(repo: panel.memory, close: { panel.memory = nil }, leave: { route in panel.memory = nil; open(route) })
                    .sheetSize(width: 620, height: 640)
                    .presentationDetents([.large])
                    .presentationDragIndicator(.visible)
            }
            .task(id: task) { await panel.load(task, store: store) }
    }
}

// MARK: In Quota and in Settings

/// Quota's way into the history of what was used.
struct InsightQuotaLinks: View {
    var body: some View {
        HStack(spacing: 10) {
            RouteLink(route: .insight(.usage)) {
                HStack(spacing: 10) {
                    IconBadge(systemName: "chart.bar.fill", color: Theme.text, size: 30)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Usage").font(.ui(.callout).weight(.semibold)).foregroundStyle(Theme.text)
                        Text("History & cost").font(.ui(.caption2)).foregroundStyle(Theme.muted)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.ui(10, weight: .semibold)).foregroundStyle(Theme.faint)
                }
                .card(padding: 12)
            }
            .buttonStyle(.plain)

            RouteLink(route: .insight(.memory(nil))) {
                HStack(spacing: 10) {
                    IconBadge(systemName: "book.closed.fill", color: Theme.text, size: 30)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Memory").font(.ui(.callout).weight(.semibold)).foregroundStyle(Theme.text)
                        Text("Project notes").font(.ui(.caption2)).foregroundStyle(Theme.muted)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.ui(10, weight: .semibold)).foregroundStyle(Theme.faint)
                }
                .card(padding: 12)
            }
            .buttonStyle(.plain)
        }
    }
}

/// Settings' Memory and Shared pages sections.
struct InsightSettings: View {
    @EnvironmentObject var store: Store
    @State private var shares: [SharedPage] = []
    @State private var test = false
    @State private var loaded = false
    @State private var problem: String?
    @State private var removing: SharedPage?
    @State private var busy: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionLabel("Memory")
            Text("Short notes that agents are given when a task starts, so they already know what earlier tasks learned about a project and how you like things done. You can read, change and add to them.")
                .font(.ui(.caption))
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                RouteLink(route: .insight(.memory(nil))) { Text("Open memory") }
                RouteLink(route: .insight(.usage)) { Text("Usage history") }
            }
            .buttonStyle(QuietButton())
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()

        VStack(alignment: .leading, spacing: 10) {
            SectionLabel("Shared pages")
            Text(test
                ? "Sharing is in test mode: a page is written to a folder on the Mac that runs switchboard, and nothing is put on the web."
                : "Conversations that have a public, read-only page. Anyone with a page's link can read it. Unshare takes it down.")
                .font(.ui(.caption))
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            if shares.isEmpty {
                Text(loaded ? "Nothing is shared. In a task's menu, \u{201C}Share a public link…\u{201D} makes a page of that one conversation." : "Loading…")
                    .font(.ui(.callout))
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                VStack(spacing: 0) {
                    ForEach(shares) { s in
                        row(s)
                        if s.id != shares.last?.id { Rectangle().fill(Theme.rule).frame(height: 1) }
                    }
                }
            }
            if let problem { Text(problem).font(.ui(.caption)).foregroundStyle(Theme.bad).fixedSize(horizontal: false, vertical: true) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
        .task { await load() }
        .confirmationDialog("Take this page down?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible) {
            Button("Unshare", role: .destructive) { if let s = removing { unshare(s) } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The link will stop working.")
        }
    }

    private func row(_ s: SharedPage) -> some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                if let id = s.task {
                    RouteLink(route: .task(id)) { Text(s.title ?? "Task #\(id)").font(.ui(.callout).weight(.medium)).foregroundStyle(Theme.text).lineLimit(1) }
                        .buttonStyle(.plain)
                } else {
                    Text(s.title ?? "A deleted task").font(.ui(.callout).weight(.medium)).lineLimit(1)
                }
                Text(line(s)).font(.ui(.caption)).foregroundStyle(Theme.muted).lineLimit(1).truncationMode(.middle)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let link = s.link {
                Button { Clipboard.copy(link.absoluteString) } label: { Image(systemName: "doc.on.doc").font(.ui(11, weight: .medium)) }
                    .buttonStyle(GhostButton())
                    .accessibilityLabel("Copy the link")
                    .help("Copy the link")
            }
            Button(busy == s.slug ? "Removing…" : "Unshare") { removing = s }
                .buttonStyle(GhostButton())
                .disabled(busy != nil)
        }
        .padding(.vertical, 4)
    }

    private func line(_ s: SharedPage) -> String {
        var bits: [String] = []
        if s.task == nil, s.title != nil { bits.append("its task was deleted") }
        bits.append(s.test ? "test mode, not on the web" : (s.url ?? ""))
        if let at = s.at { bits.append(When.ago(at, now: store.tasks?.now ?? Date().timeIntervalSince1970)) }
        return bits.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private func load() async {
        do {
            let r = try await store.shares()
            shares = r.shares
            test = r.dryRun
            loaded = true
        } catch {
            if !loaded { problem = error.localizedDescription }
        }
    }

    private func unshare(_ s: SharedPage) {
        busy = s.slug
        Task {
            do { _ = try await store.unshare(s.slug); problem = nil } catch { problem = error.localizedDescription }
            busy = nil
            await load()
        }
    }
}
