import SwiftUI

// The pieces a task's conversation is drawn from (Transcript.swift decides what they are): your messages as
// bubbles, the agent's prose, its steps folded into a line, and the two boxes you write in.

/// Something the user said: a bubble on the right, as wide as its text up to a share of the column.
struct Bubble: View {
    let text: String
    let width: CGFloat
    /// The files sent with it, shown above the text.
    var files: [Attachment] = []
    /// nil when it is short enough to show whole; otherwise whether it is cut short for now.
    var shut: Bool? = nil
    var toggle: () -> Void = {}

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            if !files.isEmpty {
                AttachmentStrip(files: files)
                    .frame(maxWidth: width, alignment: .trailing)
                    .padding(.bottom, text.isEmpty ? 0 : 2)
            }
            if !text.isEmpty {
                Text(text)
                    .font(Theme.prose)
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 8)
                    .frame(maxHeight: shut == true ? 190 : nil, alignment: .top)
                    .background(Theme.text.opacity(0.07))
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .mask {
                        VStack(spacing: 0) {
                            Rectangle()
                            if shut == true {
                                LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: 48)
                            }
                        }
                    }
                    .contextMenu { CopyButton(text: text) }
                    .frame(maxWidth: width, alignment: .trailing)
            }
            if let shut {
                Button(action: toggle) {
                    Text(shut ? "Show more" : "Show less")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 2)
                        .roomToTap()
                }
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

/// "Copy" in a message's context menu.
struct CopyButton: View {
    let text: String

    var body: some View {
        Button { Clipboard.copy(text) } label: { Label("Copy", systemImage: "doc.on.doc") }
    }
}

/// The markdown agents write, drawn natively: fenced code, headings, lists, tables, and bold, code and links
/// inside a line. Equatable, so a refresh that changes nothing doesn't parse it again.
struct Markdown: View, Equatable {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(MD.parse(text).enumerated()), id: \.offset) { i, piece in
                switch piece {
                case .code(let code):
                    ScrollView(.horizontal) {
                        Text(code)
                            .font(.system(size: 12.5, design: .monospaced))
                            .lineSpacing(3)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                    }
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.rule, lineWidth: 1))
                case .para(let s):
                    line(s)
                case .heading(let s, let big):
                    line(s)
                        .font(big ? Theme.heading : Theme.prose.weight(.semibold))
                        .padding(.top, i == 0 ? 0 : 8)
                        .padding(.bottom, -4)
                case .list(let items):
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                            HStack(alignment: .firstTextBaseline, spacing: 7) {
                                Text(item.marker).foregroundStyle(Theme.muted).monospacedDigit().frame(minWidth: 15, alignment: .trailing)
                                line(item.text)
                            }
                        }
                    }
                case .table(let rows):
                    Grid(alignment: .topLeading, horizontalSpacing: 14, verticalSpacing: 0) {
                        ForEach(Array(rows.enumerated()), id: \.offset) { r, row in
                            GridRow {
                                ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                    Text(Self.inline(cell))
                                        .fontWeight(r == 0 ? .semibold : .regular)
                                        .fixedSize(horizontal: false, vertical: true)
                                        .padding(.vertical, 5)
                                }
                            }
                            Rectangle().fill(Theme.rule).frame(height: 1).gridCellUnsizedAxes(.horizontal)
                        }
                    }
                    .font(Theme.fine)
                    .monospacedDigit()
                }
            }
        }
        .font(Theme.prose)
        .foregroundStyle(Theme.text)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func line(_ s: String) -> some View {
        Text(Self.inline(s)).lineSpacing(5).fixedSize(horizontal: false, vertical: true)
    }

    /// Bold, inline code and links. A link keeps the text's colour and is underlined instead, and only web
    /// links open: an agent's "[a.ts](src/a.ts)" stays plain text.
    private static func inline(_ s: String) -> AttributedString {
        var out = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        for run in out.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                out[run.range].swiftUI.backgroundColor = Theme.text.opacity(0.07)
            }
            guard let link = run.link else { continue }
            if ["http", "https"].contains(link.scheme?.lowercased() ?? "") {
                out[run.range].swiftUI.foregroundColor = Theme.text
                out[run.range].swiftUI.underlineStyle = Text.LineStyle(color: Theme.text.opacity(0.35))
            } else {
                out[run.range].link = nil
            }
        }
        return out
    }
}

/// What the agent did between two messages: one quiet line that opens onto its steps, hung from a rail.
struct WorkRow: View {
    let work: Work
    let open: Bool
    let toggle: () -> Void
    @State private var over = false

    var body: some View {
        if work.steps.count == 1 {
            StepRow(step: work.steps[0])
        } else {
            VStack(alignment: .leading, spacing: 0) {
                Button(action: toggle) {
                    HStack(spacing: 6) {
                        Text(label).lineLimit(1).truncationMode(.tail)
                        if work.took >= 2 {
                            Text(When.took(work.took)).font(.system(size: 12)).monospacedDigit().fixedSize()
                        }
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .rotationEffect(.degrees(open ? 90 : 0))
                            .opacity(open || over ? 1 : 0.45)
                    }
                    .font(.system(size: 13))
                    .foregroundStyle(over ? Theme.text : Theme.muted)
                    .roomToTap()
                }
                .buttonStyle(.plain)
                .onPointer { over = $0 }
                .accessibilityValue(open ? "Open" : "Closed")
                if open {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(work.steps) { StepRow(step: $0) }
                    }
                    .padding(.leading, 14)
                    .overlay(alignment: .leading) { Rectangle().fill(Theme.rule).frame(width: 1) }
                    .padding(.leading, 5)
                    .padding(.top, 10)
                    .padding(.bottom, 2)
                }
            }
        }
    }

    private var label: AttributedString {
        var strong = AttributedString(work.strong)
        strong.swiftUI.foregroundColor = Theme.text
        strong.swiftUI.font = .system(size: 13, weight: .medium)
        return AttributedString(work.lead) + strong + AttributedString(work.trail)
    }
}

/// One step on one line: what kind it was, the tool, and its argument cut to fit. A note is plain text.
struct StepRow: View {
    let step: Step

    var body: some View {
        switch step.kind {
        case .note:
            Text(note)
                .font(.system(size: 13))
                .foregroundStyle(Theme.muted)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        case .ask:
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "exclamationmark.triangle").font(.system(size: 11)).frame(width: 14)
                Text(step.text).fixedSize(horizontal: false, vertical: true)
            }
            .font(.system(size: 13))
            .foregroundStyle(Theme.warn)
        case .think:
            ThoughtRow(step: step)
        default:
            HStack(spacing: 8) {
                Image(systemName: symbol).font(.system(size: step.icon == .dot ? 4 : 11)).frame(width: 14, height: 14)
                if !step.who.isEmpty {
                    Text(step.who).fontWeight(.medium).foregroundStyle(Theme.text).lineLimit(1).layoutPriority(1)
                }
                Text(step.text).font(.system(size: 12, design: .monospaced)).lineLimit(1).truncationMode(.tail)
                if !step.bad.isEmpty {
                    Text(step.bad).font(.system(size: 12)).foregroundStyle(Theme.bad).fixedSize()
                }
            }
            .font(.system(size: 13))
            .foregroundStyle(Theme.muted)
            .help(step.full)
        }
    }

    private var symbol: String {
        switch step.icon {
        case .term: "terminal"
        case .edit: "pencil"
        case .look: "magnifyingglass"
        case .tool: "bolt"
        case .dot: "circle.fill"
        }
    }

    /// A status note carries the time it was logged.
    private var note: AttributedString {
        guard let at = step.at else { return AttributedString(step.text) }
        var time = AttributedString("  " + When.clock(at))
        time.swiftUI.font = .system(size: 12).monospacedDigit()
        time.swiftUI.foregroundColor = Theme.muted.opacity(0.8)
        return AttributedString(step.text) + time
    }
}

/// How long something has been going, counted up every second.
struct Elapsed: View {
    let since: Double

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { time in
            Text(When.took(time.date.timeIntervalSince1970 - since))
        }
        .font(.system(size: 12))
        .monospacedDigit()
        .foregroundStyle(Theme.muted)
    }
}

/// The box under a task: message its session. While it works a message waits for the end of its turn, or goes
/// straight in with ⌘Return; once it has finished, a message picks the session back up.
struct ReplyBox: View {
    @EnvironmentObject var store: Store
    @Environment(\.horizontalSizeClass) private var sizeClass
    let task: TaskItem
    /// Messages that haven't reached the agent yet.
    let waiting: [SessionMessage]
    /// The agent's checklist, shown above the box while it works.
    var todos: [Todo] = []
    let problem: String?
    /// Run a session call, show its error under the box and reload the task.
    let run: (() async throws -> Void) async -> Bool
    let sent: () -> Void
    // RootView makes the task screen once per task (.id(id)) and a refresh only hands this new values, so the
    // text being typed stays through a refresh. What isn't sent is kept per task (Drafts) and put back.
    @State private var draft = ""
    @State private var sending = false
    /// A mode just picked in the chip, shown until the daemon has it.
    @State private var modePick: String?
    /// The Options button, shared with the new-task composer.
    @AppStorage("composeMore") private var more = false
    /// The files picked for this message.
    @StateObject private var uploads = Uploads()
    @StateObject private var suggest = Suggester()
    /// A drag with files is over the box.
    @State private var dropping = false
    @FocusState private var typing: Bool

    private var live: Bool { task.isLive }
    private var trimmed: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
    /// While it works and the box is empty, the button stops the task; a message later picks the session back up.
    private var stops: Bool { live && trimmed.isEmpty && uploads.isEmpty }
    /// There is text or a file to send, and every file is up.
    private var canSend: Bool { (!trimmed.isEmpty || !uploads.ids.isEmpty) && uploads.settled }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // A question the agent is waiting on sits right above the box.
            ForEach(store.questions.filter { $0.task_id == task.id }) { QuestionCard(ask: $0).padding(.bottom, 8) }
            if live, !todos.isEmpty {
                TodoCard(todos: todos, tint: task.vendor.map(Tint.vendor) ?? Theme.warn).padding(.bottom, 8)
            }
            if !waiting.isEmpty { queue }
            VStack(alignment: .leading, spacing: 8) {
                AttachmentTray(uploads: uploads)
                SuggestionList(suggest: suggest) { suggest.take($0, into: &draft) }
                TextField(live ? "Message it while it works…" : task.planned ? "Ask for changes to the plan…" : "Follow up…",
                          text: $draft, axis: .vertical)
                    .lineLimit(1...6)
                    .textFieldStyle(.plain)
                    .font(Theme.prose)
                    .focused($typing)
                    .padding(.horizontal, 4)
                    .padding(.top, 2)
                    .accessibilityLabel("Message this session")
                    .suggestionKeys(suggest, text: $draft)
                    #if os(macOS)
                    .onSubmit {
                        typing = true
                        // Return takes the highlighted suggestion before it sends anything.
                        if let item = suggest.picked { suggest.take(item, into: &draft) } else { Task { await send(now: false) } }
                    }
                    #endif
                HStack(alignment: .bottom, spacing: 8) {
                    // The chips wrap onto a second row on a narrow screen rather than run out of the box.
                    Flow(spacing: 2, lineSpacing: 4) {
                        AttachButton(uploads: uploads)
                        MicButton(text: $draft)
                        OptionsToggle(on: $more)
                        if more { PromptsChip(text: $draft) }
                        if more || (modePick ?? task.mode) != "ask" { modeChip }
                        if more || !(task.modelPin ?? "").isEmpty || !(task.effort ?? "").isEmpty { NextTurnChips(task: task, run: run) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    Button { Task { if stops { await stop() } else { await send(now: false) } } } label: {
                        SendFace(ready: stops || canSend, busy: sending, stop: stops)
                    }
                    .buttonStyle(.plain)
                    .disabled(sending || (!canSend && !stops))
                    .accessibilityLabel(stops ? "Stop the task" : "Send message")
                }
            }
            .padding(12)
            .composerBox(focused: typing || dropping)
            .takesAttachments(uploads, store: store, focused: typing, targeted: $dropping)
            if let (text, tint) = footnote {
                Text(text)
                    .font(.system(size: 12))
                    .foregroundStyle(tint)
                    .lineLimit(2)
                    .frame(minHeight: 18, alignment: .leading)
                    .padding(.horizontal, 4)
                    .padding(.top, 8)
            }
        }
        .frame(maxWidth: 744)
        .padding(.horizontal, sizeClass == .compact ? 16 : 24)
        .padding(.top, 22)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity)
        .draft($draft, key: Drafts.task(task.id))
        .task(id: task.id) { await Catalog.shared.load(store) }
        .onChange(of: draft) { suggest.update(draft, repo: task.repo.isEmpty || ["folder", "ask", "none"].contains(task.repoMode ?? "") ? nil : task.repo, store: store) }
        // The transcript fades out behind the top of the box instead of ending at a hard edge.
        .background {
            VStack(spacing: 0) {
                LinearGradient(colors: [Theme.bg.opacity(0), Theme.bg], startPoint: .top, endPoint: .bottom).frame(height: 22)
                Theme.bg
            }
            .ignoresSafeArea(.container, edges: .bottom)
        }
        // ⌘Return sends it now. The visible button can't carry the shortcut: its own send waits for the turn.
        .background {
            Button("Send now") { Task { await send(now: true) } }
                .keyboardShortcut(.return, modifiers: .command)
                .opacity(0)
                .accessibilityHidden(true)
        }
    }

    /// Under the box: what went wrong, or on a Mac which key does what. The Mac keeps the line's height when
    /// there is nothing to say, so the box doesn't move when the task finishes.
    private var footnote: (String, Color)? {
        if let problem { return (problem, Theme.bad) }
        if uploads.failed { return (Uploads.failedNote, Theme.bad) }
        if uploads.busy { return ("Uploading… it can be sent once the files are up.", Theme.muted) }
        #if os(macOS)
        return (live ? "↩ queues it for the next turn · ⌘↩ sends it now" : " ", Theme.muted)
        #else
        return nil
        #endif
    }

    private var modeChip: some View {
        let mode = modePick ?? task.mode
        return ChipMenu(icon: Modes.icon[mode] ?? "hand.raised", text: Modes.label[mode] ?? mode, tint: mode == "bypass" ? Theme.warn : Theme.text,
                        selection: Binding(get: { mode }, set: { setMode($0, from: mode) })) {
            ForEach(Modes.all, id: \.self) { Text(Modes.label[$0] ?? $0).tag($0) }
        }
        .help("How much it may do without asking")
        .accessibilityLabel("Permission mode")
    }

    /// Waiting messages, tucked in above the box, each with a way to take it back.
    private var queue: some View {
        let shape = UnevenRoundedRectangle(topLeadingRadius: 12, topTrailingRadius: 12, style: .continuous)
        return VStack(spacing: 0) {
            ForEach(waiting) { m in
                HStack(spacing: 8) {
                    Text(m.kind == "now" ? "Next" : "Queued")
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 46, alignment: .leading)
                    Text(m.text).lineLimit(1).truncationMode(.tail).frame(maxWidth: .infinity, alignment: .leading).help(m.text)
                    if !m.attachments.isEmpty {
                        HStack(spacing: 3) {
                            Image(systemName: "paperclip").font(.system(size: 10, weight: .medium))
                            Text("\(m.attachments.count)").monospacedDigit()
                        }
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.muted)
                        .accessibilityLabel("\(m.attachments.count) file\(m.attachments.count == 1 ? "" : "s") attached")
                    }
                    if live, m.kind != "now" {
                        Button("Send now") { Task { await sendNow(m) } }.buttonStyle(GhostButton(height: 26))
                    }
                    Button { Task { _ = await run { try await store.unqueue(task: task.id, message: m.id) } } } label: {
                        Image(systemName: "xmark").font(.system(size: 10, weight: .semibold))
                    }
                    .buttonStyle(GhostButton(height: 26))
                    .accessibilityLabel("Remove this message")
                }
                .font(.system(size: 13))
                .frame(minHeight: 30)
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .padding(.vertical, 3)
        .background(Theme.inset, in: shape)
        .overlay(shape.strokeBorder(Theme.rule, lineWidth: 1))
        .padding(.horizontal, 12)
        // Its bottom edge is the box's top hairline.
        .padding(.bottom, -1)
    }

    private func send(now: Bool) async {
        let text = trimmed, files = uploads.ids
        guard canSend, !sending else { return }
        sending = true
        defer { sending = false }
        guard await run({ try await store.message(task: task.id, text: text, how: now && live ? "now" : "queue", attachments: files) }) else { return }
        if trimmed == text { draft = "" }
        uploads.clear()
        sent()
    }

    private func stop() async {
        guard !sending else { return }
        sending = true
        defer { sending = false }
        _ = await run { await store.act(task.id, "cancel") }
    }

    /// A queued message, sent straight in instead: it steers the agent as it works.
    private func sendNow(_ m: SessionMessage) async {
        _ = await run {
            try await store.unqueue(task: task.id, message: m.id)
            try await store.message(task: task.id, text: m.text, how: "now", attachments: m.attachments.map(\.id))
        }
    }

    private func setMode(_ mode: String, from old: String) {
        guard mode != old else { return }
        modePick = mode
        Task {
            _ = await run { try await store.setMode(task: task.id, mode: mode) }
            modePick = nil
        }
    }
}

/// A thread of its own beside the task: questions answered from a copy of the session, so the task carries on.
struct SideChat: View {
    @EnvironmentObject var store: Store
    let task: Int
    let messages: [SessionMessage]
    let close: () -> Void
    let reload: () async -> Void
    @State private var draft = ""
    @State private var sending = false
    @State private var problem: String?
    @State private var column: CGFloat = 324
    @FocusState private var typing: Bool

    private var trimmed: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
    /// Changes when a question or an answer lands at the foot of the thread.
    private var tail: String { "\(messages.count)|\(messages.filter { $0.answer != nil }.count)" }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text("Side chat").font(.system(size: 15, weight: .semibold)).frame(maxWidth: .infinity, alignment: .leading)
                Button(action: close) { Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)) }
                    .buttonStyle(GhostButton())
                    .accessibilityLabel("Close side chat")
            }
            .padding(.leading, 18)
            .padding(.trailing, 10)
            .padding(.top, 12)
            .padding(.bottom, 10)
            Text("Answered from a copy of this session. The task doesn't see it, and nothing gets changed.")
                .font(.system(size: 12.5))
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 18)
                .padding(.bottom, 12)
            Rectangle().fill(Theme.rule).frame(height: 1)
            thread
            composer
        }
        .background(Theme.bg)
        .draft($draft, key: Drafts.side(task))
        #if os(macOS)
        .onExitCommand(perform: close)
        .onAppear { typing = true }
        #endif
    }

    private var thread: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if messages.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Ask without interrupting").fontWeight(.semibold).foregroundStyle(Theme.text)
                            Text("What it's doing, why it chose something, what a file is for. A copy of the session answers, with everything the task knows so far, and the task carries on.")
                                .lineSpacing(3)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .font(.system(size: 13.5))
                        .foregroundStyle(Theme.muted)
                    }
                    ForEach(messages) { m in
                        Bubble(text: m.text, width: column * 0.88)
                        if let answer = m.answer {
                            Markdown(text: answer).equatable()
                        } else if m.state == "dropped" {
                            Text("No answer came back. Ask again.").font(.system(size: 13)).foregroundStyle(Theme.muted)
                        } else {
                            HStack(spacing: 8) {
                                Shimmer("Thinking")
                                Elapsed(since: m.at)
                            }
                            .font(.system(size: 13))
                        }
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { column = $0 }
                .padding(.horizontal, 18)
                .padding(.top, 16)
            }
            .scrollDismissesKeyboard(.interactively)
            .onAppear { proxy.scrollTo("end", anchor: .bottom) }
            .onChange(of: tail) { proxy.scrollTo("end", anchor: .bottom) }
        }
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .bottom, spacing: 8) {
                TextField("Ask about this task…", text: $draft, axis: .vertical)
                    .lineLimit(1...6)
                    .textFieldStyle(.plain)
                    .font(Theme.prose)
                    .focused($typing)
                    .padding(.vertical, 6)
                    .accessibilityLabel("Ask a side question")
                    #if os(macOS)
                    .onSubmit {
                        typing = true
                        Task { await ask() }
                    }
                    #endif
                Button { Task { await ask() } } label: { SendFace(ready: !trimmed.isEmpty, busy: sending) }
                    .buttonStyle(.plain)
                    .disabled(trimmed.isEmpty || sending)
                    .accessibilityLabel("Ask")
            }
            .padding(.leading, 12)
            .padding(.trailing, 10)
            .padding(.vertical, 10)
            .composerBox(focused: typing)
            if let problem {
                Text(problem).font(.system(size: 12)).foregroundStyle(Theme.bad).padding(.horizontal, 4)
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 4)
        .padding(.bottom, 12)
    }

    private func ask() async {
        let text = trimmed
        guard !text.isEmpty, !sending else { return }
        sending = true
        defer { sending = false }
        do {
            try await store.message(task: task, text: text, how: "side")
            if trimmed == text { draft = "" }
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
        await reload()
    }
}
