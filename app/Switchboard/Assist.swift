import SwiftUI

// Help with writing in the two composers: drafts that survive a restart, saved prompts behind a "/" chip,
// files offered as "@" is typed, and the agent's checklist above the reply box.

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

/// What a composer offers above its text while a "@file" or a "/prompt" is being typed.
@MainActor
final class Suggester: ObservableObject {
    struct Item: Identifiable, Equatable {
        let id: String
        /// A file's path, or a saved prompt's name.
        let title: String
        /// The start of a saved prompt's text; empty for a file.
        let detail: String
        /// The saved prompt's whole text; nil for a file.
        let prompt: String?
    }

    static let most = 8

    @Published private(set) var items: [Item] = []
    @Published private(set) var index = 0
    private var job: Task<Void, Never>?
    /// The text Escape closed the list on: it stays closed until the text changes.
    private var closedOn: String?

    var open: Bool { !items.isEmpty }
    var picked: Item? { items.indices.contains(index) ? items[index] : nil }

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
    func update(_ text: String, repo: String?, store: Store) {
        job?.cancel()
        job = nil
        if text == closedOn { return }
        closedOn = nil
        if let q = Self.slash(in: text) {
            let found = store.prompts.filter { q.isEmpty || $0.name.lowercased().contains(q) }.prefix(Self.most)
            show(found.map { Item(id: "p\($0.id)", title: $0.name, detail: String($0.text.prefix(120)), prompt: $0.text) })
        } else if let repo, !repo.isEmpty, let m = Self.mention(in: text) {
            job = Task { [weak self] in
                // A moment after typing stops, so a fast typist asks once.
                try? await Task.sleep(for: .milliseconds(160))
                guard !Task.isCancelled else { return }
                let files = (try? await store.files(repo: repo, matching: m.query)) ?? []
                guard !Task.isCancelled else { return }
                self?.show(files.prefix(Self.most).map { Item(id: "f" + $0, title: $0, detail: "", prompt: nil) })
            }
        } else {
            show([])
        }
    }

    private func show(_ next: [Item]) {
        if next != items { items = next }
        if index >= next.count { index = 0 }
    }

    func move(_ by: Int) {
        guard !items.isEmpty else { return }
        index = (index + by + items.count) % items.count
    }

    /// Put a choice into the text: a file replaces the "@partial" with "@path ", a prompt replaces it all.
    func take(_ item: Item, into text: inout String) {
        if let prompt = item.prompt {
            text = prompt
        } else if let m = Self.mention(in: text) {
            text = String(text[..<m.at]) + "@" + item.title + " "
        }
        job?.cancel()
        items = []
        index = 0
        closedOn = text
    }

    func close(on text: String) {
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
                ForEach(Array(suggest.items.enumerated()), id: \.element.id) { i, item in
                    Button { pick(item) } label: {
                        HStack(spacing: 8) {
                            Image(systemName: item.prompt == nil ? "doc" : "text.quote")
                                .font(.system(size: 11))
                                .foregroundStyle(Theme.muted)
                                .frame(width: 14)
                            if item.prompt == nil {
                                Text(item.title).font(.system(size: 12.5, design: .monospaced)).lineLimit(1).truncationMode(.head)
                            } else {
                                Text("/" + item.title).font(.system(size: 13, weight: .medium)).lineLimit(1).layoutPriority(1)
                                Text(item.detail).font(.system(size: 12.5)).foregroundStyle(Theme.muted).lineLimit(1)
                            }
                            Spacer(minLength: 0)
                        }
                        .foregroundStyle(Theme.text)
                        .padding(.horizontal, 8)
                        .padding(.vertical, Theme.tap - 1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.text.opacity(i == suggest.index ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.bottom, 6)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.rule).frame(height: 1) }
            .accessibilityLabel("Suggestions")
        }
    }
}

extension View {
    /// The arrow keys move through a composer's suggestions, Tab takes one and Escape closes them. (Return is
    /// the composer's own: it takes the highlighted one before it sends.)
    func suggestionKeys(_ suggest: Suggester, text: Binding<String>) -> some View {
        self.onKeyPress(.downArrow) {
            guard suggest.open else { return .ignored }
            suggest.move(1)
            return .handled
        }
        .onKeyPress(.upArrow) {
            guard suggest.open else { return .ignored }
            suggest.move(-1)
            return .handled
        }
        .onKeyPress(.tab) {
            guard let item = suggest.picked else { return .ignored }
            suggest.take(item, into: &text.wrappedValue)
            return .handled
        }
        .onKeyPress(.escape) {
            guard suggest.open else { return .ignored }
            suggest.close(on: text.wrappedValue)
            return .handled
        }
    }
}

// MARK: Saved prompts

/// The "/" chip in a composer: prompts kept to use again. Picking one puts its text in the composer.
struct PromptsChip: View {
    @EnvironmentObject var store: Store
    @Binding var text: String
    @State private var saving = false
    @State private var name = ""
    @State private var problem: String?
    @State private var over = false

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        Menu {
            if store.prompts.isEmpty {
                Text("No saved prompts yet")
            } else {
                ForEach(store.prompts) { p in
                    Button(p.name) { insert(p) }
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
                .font(.system(.callout, design: .monospaced).weight(.semibold))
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
        .help("Saved prompts")
        .accessibilityLabel("Saved prompts")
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
                    Image(systemName: "checklist").font(.system(size: 11, weight: .medium)).frame(width: 14)
                    Text(open ? "Checklist" : current?.text ?? "Checklist")
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Text("\(done) of \(todos.count)").font(.system(size: 12)).monospacedDigit().fixedSize()
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .rotationEffect(.degrees(open ? 90 : 0))
                        .opacity(open || over ? 1 : 0.45)
                }
                .font(.system(size: 13))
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
                                .font(.system(size: todo.done ? 9 : 8, weight: .semibold))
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
                .font(.system(size: 13))
                .accessibilityElement(children: .combine)
                .accessibilityValue(todo.done ? "Done" : todo.doing ? "In progress" : "To do")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
    }
}
