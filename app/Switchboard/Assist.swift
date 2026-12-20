import SwiftUI

// Help with writing in the two composers: drafts that survive a restart, commands (Commands.swift) and saved prompts
// behind a "/", files offered as "@" is typed, and the agent's checklist above the reply box.

// MARK: Drafts

/// Text typed but not sent, kept per composer in UserDefaults.
enum Drafts {
    static let new = "draft.new"
    static func task(_ id: Int) -> String { "draft.task.\(id)" }
    static func side(_ id: Int) -> String { "draft.side.\(id)" }

    static func get(_ key: String) -> String { UserDefaults.standard.string(forKey: key) ?? "" }

    static func set(_ text: String, for key: String) {
        if text.isEmpty {
            UserDefaults.standard.removeObject(forKey: key)
        } else if text != UserDefaults.standard.string(forKey: key) {
            UserDefaults.standard.set(String(text.prefix(20000)), forKey: key)
        }
    }
}

extension View {
    /// Keep a composer's text under `key`: put back when the composer appears, saved as it changes.
    func draft(_ text: Binding<String>, key: String) -> some View {
        onAppear { if text.wrappedValue.isEmpty { text.wrappedValue = Drafts.get(key) } }
            .onChange(of: text.wrappedValue) { Drafts.set(text.wrappedValue, for: key) }
    }
}

// MARK: Suggestions as you type

/// What a composer offers above its text while a "@file", a "/command" or a "/prompt" is being typed.
@MainActor
final class Suggester: ObservableObject {
    struct Item: Identifiable, Equatable {
        enum Kind: Equatable {
            case file
            /// The saved prompt's whole text.
            case prompt(String)
            case command
            /// One of the things a command picks from: the command's name, and the value.
            case choice(String, String)
            /// A command with its text being typed: a line that says what Return will do, not something to take.
            case hint
        }

        let id: String
        let kind: Kind
        /// A file's path; a command's, a saved prompt's or a choice's name.
        let title: String
        /// What a command takes, in a word.
        var takes = ""
        /// The start of a saved prompt's text, or what a command does; empty for a file.
        var detail = ""
        var icon = "doc"
    }

    static let most = 8

    @Published private(set) var items: [Item] = []
    @Published private(set) var index = 0
    private var job: Task<Void, Never>?
    /// The box's commands, as of the last look.
    private var commands: [Command] = []
    /// The text Escape closed the list on: it stays closed until the text changes.
    private var closedOn: String?

    var open: Bool { !items.isEmpty }
    /// The choice Return takes.
    var picked: Item? { items.indices.contains(index) && !hinting ? items[index] : nil }
    /// The list is only a line about the command being typed.
    var hinting: Bool { items.first?.kind == .hint }

    /// The "@partial" a text ends with: what was typed after the "@", and where the "@" starts.
    static func mention(in text: String) -> (query: String, at: String.Index)? {
        guard let at = text.lastIndex(of: "@") else { return nil }
        let q = text[text.index(after: at)...]
        guard !q.isEmpty, q.count <= 80, !q.contains(where: \.isWhitespace) else { return nil }
        if at != text.startIndex, !text[text.index(before: at)].isWhitespace { return nil }
        return (String(q), at)
    }

    /// The "/name" being typed: only when it is all the composer holds.
    static func slash(in text: String) -> String? {
        guard text.hasPrefix("/"), text.count <= 60, !text.contains(where: \.isWhitespace) else { return nil }
        return String(text.dropFirst()).lowercased()
    }

    /// Look again after the text changed. `repo` is the project whose files "@" offers; nil offers none.
    func update(_ text: String, repo: String?, commands all: [Command], store: Store) {
        job?.cancel()
        job = nil
        commands = Slash.open(all, store.prompts)
        if text == closedOn { return }
        closedOn = nil
        if let q = Self.slash(in: text) {
            let found = store.prompts.filter { q.isEmpty || $0.name.lowercased().contains(q) }
            show(Slash.find(q, commands).map(Self.row)
                + found.map { Item(id: "p\($0.id)", kind: .prompt($0.text), title: $0.name, detail: String($0.text.prefix(120)), icon: "text.quote") })
        } else if let (name, rest) = Slash.split(text), let rest, let c = commands.first(where: { $0.takes != nil && $0.named(name) }) {
            // The name is there and something follows it: its choices, or a line that says what Return will do.
            if let choices = c.choices {
                show(Slash.match(rest, choices()).map { Item(id: "c\($0.value)", kind: .choice(c.name, $0.value), title: $0.label, detail: $0.note, icon: c.icon) })
            } else {
                var row = Self.row(c)
                row = Item(id: "h" + row.id, kind: .hint, title: row.title, takes: row.takes, detail: row.detail, icon: row.icon)
                show([row])
            }
        } else if let repo, !repo.isEmpty, let m = Self.mention(in: text) {
            job = Task { [weak self] in
                // A moment after typing stops, so a fast typist asks once.
                try? await Task.sleep(for: .milliseconds(160))
                guard !Task.isCancelled else { return }
                let files = (try? await store.files(repo: repo, matching: m.query)) ?? []
                guard !Task.isCancelled else { return }
                self?.show(files.prefix(Self.most).map { Item(id: "f" + $0, kind: .file, title: $0) })
            }
        } else {
            show([])
        }
    }

    private static func row(_ c: Command) -> Item {
        Item(id: "/" + c.name, kind: .command, title: "/" + c.name, takes: c.takes ?? "", detail: c.says, icon: c.icon)
    }

    private func show(_ next: [Item]) {
        guard next != items else { return }
        // The best match is first: a list that changed starts there.
        items = next
        index = 0
    }

    func move(_ by: Int) {
        guard !items.isEmpty else { return }
        index = (index + by + items.count) % items.count
    }

    /// Take a choice: a file replaces the "@partial" with "@path ", a prompt replaces all of the text, and a command is
    /// done. A command that still needs something is put in the box to be finished; with Tab, so is one that could take more.
    func take(_ item: Item, in text: Binding<String>, tab: Bool = false) {
        let command = { (name: String) in self.commands.first { $0.name == name } }
        var then: () -> Void = {}
        switch item.kind {
        case .hint: return
        case .file:
            let typed = text.wrappedValue
            if let m = Self.mention(in: typed) { text.wrappedValue = String(typed[..<m.at]) + "@" + item.title + " " }
        case .prompt(let prompt):
            text.wrappedValue = prompt
        case .command:
            guard let c = command(String(item.title.dropFirst())) else { return }
            if c.must || (tab && c.takes != nil) {
                // Not closed on this text: what it can take is listed next.
                close(on: nil)
                text.wrappedValue = "/\(c.name) "
                return
            }
            text.wrappedValue = ""
            then = { c.run("") }
        case .choice(let name, let value):
            guard let c = command(name) else { return }
            text.wrappedValue = ""
            then = { c.run(value) }
        }
        close(on: text.wrappedValue)
        then()
    }

    func close(on text: String?) {
        job?.cancel()
        items = []
        index = 0
        closedOn = text
    }
}

/// The choices, listed above a composer's text.
struct SuggestionList: View {
    @ObservedObject var suggest: Suggester
    let pick: (Suggester.Item) -> Void

    var body: some View {
        if suggest.open {
            VStack(alignment: .leading, spacing: 1) {
                // A long list scrolls, with the half row at its foot to say so.
                if suggest.items.count > Suggester.most {
                    ScrollViewReader { proxy in
                        ScrollView { rows }
                            .frame(height: Self.row * (CGFloat(Suggester.most) - 0.5))
                            .onChange(of: suggest.picked?.id) { if let id = suggest.picked?.id { proxy.scrollTo(id) } }
                    }
                } else {
                    rows
                }
            }
            .padding(.bottom, 6)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.rule).frame(height: 1) }
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Suggestions")
        }
    }

    #if os(macOS)
    private static let row: CGFloat = 28
    #else
    private static let row: CGFloat = 42
    #endif

    private var rows: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(suggest.items.enumerated()), id: \.element.id) { i, item in
                Button { pick(item) } label: {
                    HStack(spacing: 8) {
                        Image(systemName: item.icon)
                            .font(.ui(11))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 14)
                        if item.kind == .file {
                            Text(item.title).font(.ui(12.5, design: .monospaced)).lineLimit(1).truncationMode(.head)
                        } else {
                            name(item).lineLimit(1).layoutPriority(1)
                            Text(item.detail).font(.ui(12.5)).foregroundStyle(Theme.muted).lineLimit(1)
                        }
                        Spacer(minLength: 0)
                    }
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 8)
                    .frame(maxWidth: .infinity, minHeight: Self.row, alignment: .leading)
                    .background(Theme.text.opacity(i == suggest.index && item.kind != .hint ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .allowsHitTesting(item.kind != .hint)
                .id(item.id)
            }
        }
    }

    private func name(_ item: Suggester.Item) -> Text {
        var slash = ""
        if case .prompt = item.kind { slash = "/" }
        let title = Text(slash + item.title).font(.ui(13, weight: .medium))
        return item.takes.isEmpty ? title : title + Text(" " + item.takes).font(.ui(13)).foregroundStyle(Theme.faint)
    }
}

extension View {
    /// The arrow keys move through a composer's suggestions, Tab takes one and Escape closes them. (Return is
    /// the composer's own: it takes the highlighted one before it sends.)
    func suggestionKeys(_ suggest: Suggester, text: Binding<String>) -> some View {
        self.onKeyPress(.downArrow) {
            guard suggest.open, !suggest.hinting else { return .ignored }
            suggest.move(1)
            return .handled
        }
        .onKeyPress(.upArrow) {
            guard suggest.open, !suggest.hinting else { return .ignored }
            suggest.move(-1)
            return .handled
        }
        .onKeyPress(.tab) {
            guard let item = suggest.picked else { return suggest.hinting ? .handled : .ignored }
            suggest.take(item, in: text, tab: true)
            return .handled
        }
        .onKeyPress(.escape) {
            guard suggest.open else { return .ignored }
            suggest.close(on: text.wrappedValue)
            return .handled
        }
    }
}

extension View {
    /// Shift-Return starts a new line in a Mac text box, as Option-Return does, instead of sending what is typed
    /// (a vertical text field otherwise treats it as Return). On an iPhone or iPad Return is already a new line.
    func newlineKeys() -> some View {
        #if os(macOS)
        self.onKeyPress(.return, phases: [.down, .repeat]) { press in
            guard press.modifiers.contains(.shift), !press.modifiers.contains(.command),
                  let field = NSApp.keyWindow?.firstResponder as? NSTextView
            else { return .ignored }
            field.insertNewlineIgnoringFieldEditor(nil)
            return .handled
        }
        #else
        self
        #endif
    }
}

// MARK: Saved prompts

/// The "/" chip in a composer: its commands, and prompts kept to use again. Picking a prompt puts its text in the
/// composer; picking a command does it, or puts it in front of what is typed when it takes that.
struct PromptsChip: View {
    @EnvironmentObject var store: Store
    @Binding var text: String
    let commands: [Command]
    @State private var saving = false
    @State private var name = ""
    @State private var problem: String?
    @State private var over = false

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        Menu {
            Section("Commands") {
                ForEach(Slash.open(commands, store.prompts), id: \.name) { c in
                    if let choices = c.choices {
                        Menu {
                            ForEach(choices(), id: \.value) { o in Button(o.label) { c.run(o.value) } }
                        } label: { Label("/\(c.name)", systemImage: c.icon) }
                    } else {
                        Button { pick(c) } label: { Label("/\(c.name)", systemImage: c.icon) }.help(c.says)
                    }
                }
            }
            Section("Saved prompts") {
                if store.prompts.isEmpty {
                    Text("No saved prompts yet")
                } else {
                    ForEach(store.prompts) { p in
                        Button(p.name) { insert(p) }
                    }
                }
            }
            Divider()
            Button("Save current as…") {
                name = ""
                saving = true
            }
            .disabled(trimmed.isEmpty)
            if !store.prompts.isEmpty {
                Menu("Delete") {
                    ForEach(store.prompts) { p in
                        Button(p.name, role: .destructive) { Task { await remove(p) } }
                    }
                }
            }
        } label: {
            Text("/")
                .font(.ui(.callout).monospaced().weight(.semibold))
                .foregroundStyle(Theme.text)
                .padding(.horizontal, 10)
                .padding(.vertical, Theme.tap)
                .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .background(Theme.text.opacity(over ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .onPointer { over = $0 }
        .help("Commands and saved prompts (or type /)")
        .accessibilityLabel("Commands and saved prompts")
        .task { await store.loadPrompts() }
        .alert("Save this prompt", isPresented: $saving) {
            TextField("Name, like review", text: $name)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
            Button("Save") { Task { await save() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("It is kept under this name. A prompt that already has the name is replaced.")
        }
        .alert("That didn't work", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(problem ?? "")
        }
    }

    private func pick(_ c: Command) {
        let typed = Slash.split(text) == nil && text != "/" ? trimmed : ""
        if c.must || (c.takes != nil && !typed.isEmpty) {
            text = "/\(c.name) \(typed)"
        } else {
            if typed.isEmpty { text = "" }
            c.run("")
        }
    }

    /// Into an empty composer as it is; after what is already written otherwise.
    private func insert(_ p: SavedPrompt) {
        if trimmed.isEmpty || Suggester.slash(in: text) != nil {
            text = p.text
        } else {
            text += (text.hasSuffix("\n") ? "" : "\n") + p.text
        }
    }

    private func save() async {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !n.isEmpty, !trimmed.isEmpty else { return }
        do { try await store.savePrompt(name: n.hasPrefix("/") ? String(n.dropFirst()) : n, text: trimmed) } catch { problem = error.localizedDescription }
    }

    private func remove(_ p: SavedPrompt) async {
        do { try await store.deletePrompt(p.id) } catch { problem = error.localizedDescription }
    }
}

// MARK: The agent's checklist

/// The agent's own to-do list while it works, above the reply box: how far along it is, and what it is on now.
struct TodoCard: View {
    @Environment(\.accessibilityReduceMotion) private var still
    let todos: [Todo]
    /// The colour of whoever is running the task: the lamp of the item in progress.
    let tint: Color
    @AppStorage("todosOpen") private var open = true
    @State private var over = false

    private var done: Int { todos.filter(\.done).count }
    private var current: Todo? { todos.first(where: \.doing) ?? todos.first { !$0.done } }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(still ? nil : .easeOut(duration: 0.15)) { open.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "checklist").font(.ui(11, weight: .medium)).frame(width: 14)
                    Text(open ? "Checklist" : current?.text ?? "Checklist")
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Text("\(done) of \(todos.count)").font(.ui(12)).monospacedDigit().fixedSize()
                    Image(systemName: "chevron.right")
                        .font(.ui(9, weight: .semibold))
                        .rotationEffect(.degrees(open ? 90 : 0))
                        .opacity(open || over ? 1 : 0.45)
                }
                .font(.ui(13))
                .foregroundStyle(over ? Theme.text : Theme.muted)
                .padding(.horizontal, 12)
                .frame(minHeight: 34)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onPointer { over = $0 }
            .accessibilityLabel("Checklist, \(done) of \(todos.count) done")
            .accessibilityValue(open ? "Open" : "Closed")
            if open {
                // As tall as its items up to a point, then it scrolls.
                ViewThatFits(in: .vertical) {
                    list
                    ScrollView { list }
                }
                .frame(maxHeight: 172)
                .padding(.bottom, 8)
            }
        }
        .background(Theme.surface, in: shape)
        .overlay(shape.strokeBorder(Theme.rule, lineWidth: 1))
    }

    private var list: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(todos.enumerated()), id: \.offset) { _, todo in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Group {
                        if todo.doing {
                            Lamp(color: tint, live: true, size: 7)
                        } else {
                            Image(systemName: todo.done ? "checkmark" : "circle")
                                .font(.ui(todo.done ? 9 : 8, weight: .semibold))
                                .foregroundStyle(Theme.faint)
                        }
                    }
                    .frame(width: 14)
                    Text(todo.text)
                        .strikethrough(todo.done, color: Theme.faint)
                        .fontWeight(todo.doing ? .medium : .regular)
                        .foregroundStyle(todo.done ? Theme.faint : todo.doing ? Theme.text : Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .font(.ui(13))
                .accessibilityElement(children: .combine)
                .accessibilityValue(todo.done ? "Done" : todo.doing ? "In progress" : "To do")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
    }
}
