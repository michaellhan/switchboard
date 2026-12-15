import SwiftUI
import UniformTypeIdentifiers

// What can be done to a task from its row in the list or from its header: pin, rename, run again, archive,
// delete; and its transcript as markdown, to copy or share.

enum Clipboard {
    static func copy(_ text: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #else
        UIPasteboard.general.string = text
        #endif
    }
}

/// Runs a task's actions and holds what their dialogs need. One per list or header.
@MainActor
final class TaskActions: ObservableObject {
    enum Kind { case pin, rename, fork, archive, delete, then }

    @Published var renaming: TaskItem?
    @Published var name = ""
    @Published var deleting: TaskItem?
    /// The task that "Then…" was picked on: a request to run when it finishes (Automations.swift).
    @Published var chaining: TaskItem?
    @Published var problem: String?
    /// Called after an action changed something, e.g. to load the task again.
    var changed: () async -> Void = {}

    func run(_ kind: Kind, _ task: TaskItem, store: Store, go: @escaping (Route) -> Void) {
        switch kind {
        case .rename:
            name = task.named ?? ""
            renaming = task
        case .delete:
            deleting = task
        case .then:
            chaining = task
        case .pin:
            attempt { try await store.pin(task.id, !task.pinned) }
        case .archive:
            attempt { try await store.archive(task.id, !task.archived) }
        case .fork:
            attempt {
                if let made = try await store.fork(task.id) { go(.task(made)) }
            }
        }
    }

    func rename(store: Store) {
        guard let task = renaming else { return }
        let title = name
        renaming = nil
        attempt { try await store.rename(task.id, to: title) }
    }

    /// `showing` is the pane on screen: deleting the task it shows goes back to New task.
    func delete(store: Store, showing: Route?, go: @escaping (Route) -> Void) {
        guard let task = deleting else { return }
        deleting = nil
        attempt {
            try await store.delete(task.id)
            if showing == .task(task.id) { go(.compose) }
        }
    }

    private func attempt(_ work: @escaping () async throws -> Void) {
        Task {
            do {
                try await work()
                await changed()
            } catch {
                problem = error.localizedDescription
            }
        }
    }
}

/// The menu items for one task: in a row's context menu and in the header's menu.
struct TaskMenuItems: View {
    let task: TaskItem
    let run: (TaskActions.Kind) -> Void

    var body: some View {
        Button { run(.pin) } label: { Label(task.pinned ? "Unpin" : "Pin", systemImage: task.pinned ? "pin.slash" : "pin") }
        Button { run(.rename) } label: { Label("Rename…", systemImage: "pencil") }
        Button { run(.fork) } label: { Label("Run again", systemImage: "arrow.triangle.2.circlepath") }
        Button { run(.then) } label: { Label("Then…", systemImage: "arrow.turn.down.right") }
        Button { run(.archive) } label: { Label(task.archived ? "Unarchive" : "Archive", systemImage: "archivebox") }
        Divider()
        Button(role: .destructive) { run(.delete) } label: { Label("Delete…", systemImage: "trash") }
    }
}

extension View {
    /// The rename and delete dialogs of a list's or header's task actions.
    func taskDialogs(_ actions: TaskActions, store: Store, showing: Route?, go: @escaping (Route) -> Void) -> some View {
        modifier(TaskDialogs(actions: actions, store: store, showing: showing, go: go))
    }
}

private struct TaskDialogs: ViewModifier {
    @ObservedObject var actions: TaskActions
    let store: Store
    let showing: Route?
    let go: (Route) -> Void

    func body(content: Content) -> some View {
        content
            .sheet(item: $actions.chaining) { ThenSheet(task: $0).environmentObject(store) }
            .alert("Rename task", isPresented: Binding(get: { actions.renaming != nil }, set: { if !$0 { actions.renaming = nil } })) {
                TextField("Name", text: $actions.name)
                Button("Save") { actions.rename(store: store) }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Leave it empty to go back to the first line of the prompt.")
            }
            .alert("Delete this task?", isPresented: Binding(get: { actions.deleting != nil }, set: { if !$0 { actions.deleting = nil } })) {
                Button("Delete", role: .destructive) { actions.delete(store: store, showing: showing, go: go) }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("\u{201C}\(String((actions.deleting?.title ?? "").prefix(80)))\u{201D} and its conversation are removed for good. Archive it instead to keep it out of the way.")
            }
            .alert("That didn't work", isPresented: Binding(get: { actions.problem != nil }, set: { if !$0 { actions.problem = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(actions.problem ?? "")
            }
    }
}

/// A task's whole conversation as a markdown file, fetched when a share target asks for it.
struct TranscriptFile: Transferable {
    let task: Int
    let title: String
    let text: @Sendable () async throws -> String

    private static let markdown = UTType(filenameExtension: "md") ?? .plainText

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(exportedContentType: markdown) { item in
            let text = try await item.text()
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("switchboard-export", isDirectory: true)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let safe = item.title.map { $0.isLetter || $0.isNumber || $0 == " " || $0 == "-" ? $0 : "-" }
            let stem = String(String(safe).trimmingCharacters(in: .whitespaces).prefix(60))
            let url = dir.appendingPathComponent("\(stem.isEmpty ? "Task" : stem) (#\(item.task)).md")
            try text.write(to: url, atomically: true, encoding: .utf8)
            return SentTransferredFile(url)
        }
    }
}

extension Transcript {
    /// The conversation as markdown, made here when the daemon is too old to export it.
    static func markdown(_ t: TaskItem, blocks: [Block], name: (String) -> String) -> String {
        markdown(blocks, who: t.vendor.map(name) ?? "Agent", into: ["# " + t.title, ""]).joined(separator: "\n")
    }

    private static func markdown(_ blocks: [Block], who: String, into head: [String]) -> [String] {
        var out = head
        for b in blocks {
            switch b.kind {
            case .you(let text, _, let files):
                out += ["## You", "", text] + files.map { "\n_Attached: \($0.name)_" } + [""]
            case .process(let p):
                out = markdown(p.parts, who: who, into: out)
            case .answer(let a):
                out += ["## " + (a.title.isEmpty ? who : a.title), "", a.text, ""] + (a.foot.isEmpty ? [] : ["_" + a.foot + "_", ""])
            case .said(let text, let title):
                out += ["### " + (title.isEmpty ? who : title), "", text, ""]
            case .problem(let text):
                out += ["> " + text.replacingOccurrences(of: "\n", with: "\n> "), ""]
            case .work(let work):
                let line = work.steps.count == 1 ? work.steps[0].text : work.lead + work.strong + work.trail
                if !line.isEmpty, work.steps.count > 1 || work.steps[0].kind != .think { out += ["_" + line + "_", ""] } // reasoning stays out
            case .shown(_, let files):
                out += files.map { "_Picture: \($0.name)_" } + [""]
            case .asked(let text):
                out += ["### Question", "", text.replacingOccurrences(of: "\n", with: "  \n"), ""]
            case .approval, .next:
                break
            }
        }
        return out
    }
}

/// A header's "more" button: an icon that opens a menu, as quiet as a ghost button.
struct GhostMenu<Items: View>: View {
    let icon: String
    let label: String
    @ViewBuilder let items: () -> Items
    @State private var over = false

    var body: some View {
        Menu {
            items()
        } label: {
            Image(systemName: icon)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(over ? Theme.text : Theme.muted)
                .frame(minWidth: 30, minHeight: 30)
                #if os(iOS)
                .frame(minWidth: 44, minHeight: 44)
                #endif
                .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .background(Theme.text.opacity(over ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .onPointer { over = $0 }
        .accessibilityLabel(label)
    }
}
