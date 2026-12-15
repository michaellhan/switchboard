import SwiftUI

// The pieces a task's conversation is drawn from (Transcript.swift decides what they are): your messages as
// bubbles, the process on one shut line, the answer, and the two boxes you write in.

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
    /// Something said along the way: smaller and muted, so the answer stands out.
    var quiet = false

    var body: some View {
        VStack(alignment: .leading, spacing: quiet ? 9 : 14) {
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
                case .quote(let s):
                    line(s)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 12)
                        .padding(.leading, 16)
                        .padding(.trailing, 12)
                        .background(Theme.inset, in: RoundedRectangle(cornerRadius: 9))
                        .overlay(alignment: .leading) {
                            Capsule().fill(Theme.muted).frame(width: 3).padding(.vertical, 9)
                        }
                case .heading(let s, let big):
                    line(s)
                        .font(big ? Theme.heading : Theme.prose.weight(.semibold))
                        .accessibilityAddTraits(.isHeader)
                        .padding(.top, i == 0 ? 0 : 12)
                case .list(let items):
                    VStack(alignment: .leading, spacing: quiet ? 5 : 9) {
                        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text(item.marker).foregroundStyle(Theme.muted).monospacedDigit().frame(minWidth: 16, alignment: .trailing)
                                line(item.text)
                            }
                        }
                    }
                case .table(let rows):
                    ViewThatFits(in: .horizontal) {
                        table(rows)
                        VStack(alignment: .leading, spacing: 5) {
                            ScrollView(.horizontal) { table(rows) }
                            Label("Scroll for more columns", systemImage: "arrow.left.and.right")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                }
            }
        }
        .font(quiet ? .system(size: 13.5) : Theme.prose)
        .foregroundStyle(quiet ? Theme.muted : Theme.text)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func line(_ s: String) -> some View {
        Text(Self.inline(s)).lineSpacing(5).fixedSize(horizontal: false, vertical: true)
    }

    private func table(_ rows: [[String]]) -> some View {
        Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                GridRow {
                    ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                        Text(Self.inline(cell))
                            .fontWeight(index == 0 ? .semibold : .regular)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(minWidth: 64, maxWidth: 194, alignment: .topLeading)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                    }
                }
                .background(index == 0 ? Theme.inset : Theme.surface)
                if index < rows.count - 1 {
                    Rectangle().fill(Theme.rule).frame(height: 1).gridCellUnsizedAxes(.horizontal)
                }
            }
        }
        .font(Theme.fine)
        .monospacedDigit()
        .fixedSize(horizontal: true, vertical: false)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.rule, lineWidth: 1))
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

/// A live task's state: a word and how long it has been at it, or what it waits for from the user.
struct DoingLabel: View {
    let now: Doing

    var body: some View {
        HStack(spacing: 8) {
            if now.waits {
                Lamp(color: Theme.warn, live: true)
                Text(now.word).foregroundStyle(Theme.muted)
            } else {
                Shimmer(now.word)
                Elapsed(since: now.since)
            }
        }
        .font(.system(size: 13))
        .fixedSize()
    }
}

/// One turn's process: a quiet line, shut until it is asked for, that opens onto everything the agent did and
/// said on the way to its answer, hung from a rail.
struct ProcessRow<Parts: View>: View {
    let process: TurnProcess
    let open: Bool
    let toggle: () -> Void
    @ViewBuilder let parts: () -> Parts
    @State private var over = false

    var body: some View {
        if process.parts.isEmpty {
            line
        } else {
            VStack(alignment: .leading, spacing: 0) {
                Button(action: toggle) {
                    HStack(spacing: 6) {
                        line
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .rotationEffect(.degrees(open ? 90 : 0))
                            .opacity(open || over ? 1 : 0.45)
                    }
                    .foregroundStyle(over ? Theme.text : Theme.muted)
                    .roomToTap()
                }
                .buttonStyle(.plain)
                .onPointer { over = $0 }
                .accessibilityValue(open ? "Open" : "Closed")
                .accessibilityHint("Shows how the agent got to its answer")
                if open {
                    VStack(alignment: .leading, spacing: 12) { parts() }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.leading, 14)
                        .overlay(alignment: .leading) { Rectangle().fill(Theme.rule).frame(width: 1) }
                        .padding(.leading, 5)
                        .padding(.top, 10)
                        .padding(.bottom, 2)
                }
            }
        }
    }

    @ViewBuilder private var line: some View {
        if let now = process.now {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                DoingLabel(now: now)
                // Why it is waiting is worth reading whole; the agent's words along the way are only a glimpse.
                if !now.line.isEmpty { Text("· " + now.line).lineLimit(now.word.hasPrefix("Waiting") ? 3 : 1).truncationMode(.tail).multilineTextAlignment(.leading) }
            }
            .font(.system(size: 13))
            .foregroundStyle(Theme.muted)
        } else {
            Text(label).font(.system(size: 13)).lineLimit(1).truncationMode(.tail)
        }
    }

    private var label: AttributedString {
        var strong = AttributedString(process.strong)
        strong.swiftUI.foregroundColor = Theme.text
        strong.swiftUI.font = .system(size: 13, weight: .medium)
        return AttributedString(process.lead) + strong + AttributedString(process.trail)
    }
}

/// The answer: plain text, and under it one quiet line with what became of the work and a copy button. The
/// header says which agent it is, so only a plan or a task in trouble has a title of its own.
struct AnswerView: View {
    let answer: Answer
    /// The task's own lamp, for its outcome.
    let outcome: Color
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !answer.title.isEmpty {
                HStack(spacing: 7) {
                    if answer.title != "Plan" { Lamp(color: outcome) }
                    Text(answer.title)
                }
                .font(.system(size: 12.5, weight: .semibold))
            }
            Markdown(text: answer.text).equatable()
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if let now = answer.now {
                    DoingLabel(now: now)
                } else if !answer.foot.isEmpty {
                    Lamp(color: outcome, size: 7)
                    Text(answer.foot).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
                copy
            }
            .font(.system(size: 13))
            .foregroundStyle(Theme.muted)
            .padding(.top, 2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contextMenu { CopyButton(text: answer.text) }
    }

    private var copy: some View {
        Button {
            Clipboard.copy(answer.text)
            copied = true
            Task {
                try? await Task.sleep(for: .seconds(1.4))
                copied = false
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Theme.muted)
                .frame(width: 16, height: 18)
                .roomToTap()
        }
        .buttonStyle(.plain)
        .help("Copy")
        .accessibilityLabel(copied ? "Copied" : "Copy")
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

/// A message the agent doesn't have yet: a bubble at the foot of the conversation that says where it is, with what can
/// still be done about it. Until a Mac takes it, it can be taken back to edit or sent at once.
struct WaitingBubble<Content: View>: View {
    let message: SessionMessage
    let task: TaskItem
    let copy: () -> Void
    let takeBack: () async -> Void
    let sendNow: () async -> Void
    @ViewBuilder let bubble: () -> Content
    @State private var busy = false

    /// It waits with the daemon, so it can still be changed.
    private var held: Bool { !message.leaving && !message.delivering }

    #if os(iOS)
    private let height: CGFloat = 36
    #else
    private let height: CGFloat = 28
    #endif

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            bubble()
            HStack(spacing: 2) {
                Text(message.place(in: task)).font(.system(size: 13)).foregroundStyle(Theme.muted).padding(.horizontal, 8)
                icon("doc.on.doc", "Copy", action: copy)
                if held {
                    icon("xmark", "Take it back to edit") { act(takeBack) }
                    if !task.isLive {
                        Button("Send") { act(sendNow) }
                            .buttonStyle(GhostButton(height: height))
                            .help("Start the task again with this message")
                    } else if task.status == "running", message.kind != "now" {
                        Button("Send now") { act(sendNow) }
                            .buttonStyle(GhostButton(height: height))
                            .help("Cut off what it's doing and send this now")
                    }
                }
            }
            .disabled(busy)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private func icon(_ name: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: name).font(.system(size: 12, weight: .medium)).frame(width: 14) }
            .buttonStyle(GhostButton(height: height))
            .help(label)
            .accessibilityLabel(label)
    }

    private func act(_ job: @escaping () async -> Void) {
        guard !busy else { return }
        busy = true
        Task {
            await job()
            busy = false
        }
    }
}

/// The box under a task: message its session. While it works a message goes in after its current step, or at once
/// with ⌘Return; once it has finished, a message picks the session back up.
struct ReplyBox: View {
    @EnvironmentObject var store: Store
    @Environment(\.horizontalSizeClass) private var sizeClass
    let task: TaskItem
    /// A message just taken back, to edit: it goes into the box, which then clears this.
    @Binding var returned: SessionMessage?
    /// The agent's checklist, shown above the box while it works.
    var todos: [Todo] = []
    /// The commands the task's screen carries out; the box adds the ones about its own message (Commands.swift).
    var screen: [Command] = []
    /// The side chat or the changes are open beside the task: the keyboard comes back here when they close.
    var beside = false
    /// Says something at the top of the pane for a moment.
    var note: (String) -> Void = { _ in }
    let problem: String?
    /// Run a session call, show its error under the box and reload the task.
    let run: (() async throws -> Void) async -> Bool
    /// Send a message: text, queue or now, permission mode, files. It is in the conversation at once; false when it
    /// didn't get through.
    let post: (String, String, String?, [Attachment]) async -> Bool
    // RootView makes the task screen once per task (.id(id)) and a refresh only hands this new values, so the
    // text being typed stays through a refresh. What isn't sent is kept per task (Drafts) and put back.
    @State private var draft = ""
    @State private var sending = false
    /// A mode just picked in the chip, shown until the daemon has it.
    @State private var modePick: String?
    /// The Options button, shared with the new-task composer.
    @AppStorage("composeMore") private var more = false
    @State private var replyToolsOpen = false
    /// The files picked for this message.
    @StateObject private var uploads = Uploads()
    @StateObject private var suggest = Suggester()
    @ObservedObject private var catalog = Catalog.shared
    /// A drag with files is over the box.
    @State private var dropping = false
    /// The microphone is on.
    @State private var hearing = false
    @FocusState private var typing: Bool

    private var live: Bool { task.isLive }
    private var trimmed: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
    /// While it works and the box is empty, the button stops the task; a message later picks the session back up.
    private var stops: Bool { live && !hearing && trimmed.isEmpty && uploads.isEmpty }
    /// There is text or a file to send, and every file is up.
    private var canSend: Bool { (!trimmed.isEmpty || !uploads.ids.isEmpty) && uploads.settled }

    private var mode: String { modePick ?? task.mode }
    private var compactIdle: Bool {
        sizeClass == .compact && !live && !typing && !hearing && !dropping && draft.isEmpty && uploads.isEmpty
    }
    private var collapsed: Bool { compactIdle && !replyToolsOpen }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // A question the agent is waiting on sits right above the box.
            ForEach(store.askCards.filter { $0.task_id == task.id }) { QuestionCard(ask: $0).padding(.bottom, 8) }
            if live, !todos.isEmpty {
                TodoCard(todos: todos, tint: task.vendor.map(Tint.vendor) ?? Theme.warn).padding(.bottom, 8)
            }
            VStack(alignment: .leading, spacing: 8) {
                AttachmentTray(uploads: uploads)
                SuggestionList(suggest: suggest) { take($0) }
                HStack(spacing: 4) {
                    TextField(hearing ? "Listening…" : live ? "Message it while it works…" : task.planned ? "Ask for changes to the plan…" : "Follow up…",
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
                            if let item = suggest.picked { take(item) } else { Task { await send(now: false) } }
                        }
                        #endif
                    // On a phone the microphone is always here, one tap away, and stays put while it listens.
                    if sizeClass == .compact {
                        MicButton(text: $draft, hearing: $hearing, brief: true)
                            .frame(width: hearing ? 0 : nil, height: hearing ? 0 : nil)
                            .opacity(hearing ? 0 : 1)
                    }
                    if !hearing && (compactIdle || replyToolsOpen) { replyToolsButton }
                }
                if !collapsed { replyActions }
            }
            .padding(.leading, 12)
            .padding(.trailing, collapsed ? 3 : 12)
            .padding(.vertical, collapsed ? 1 : 12)
            .composerBox(focused: typing || dropping, hearing: hearing)
            .takesAttachments(uploads, store: store, focused: typing, targeted: $dropping)
            .keyboardHome($typing, away: beside)
            #if os(macOS)
            .onChange(of: beside) { if !beside { typing = true } }
            #endif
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
        .padding(.top, collapsed ? 8 : 22)
        .padding(.bottom, collapsed ? 6 : 12)
        .frame(maxWidth: .infinity)
        .draft($draft, key: Drafts.task(task.id))
        .onChange(of: returned) {
            guard let m = returned else { return }
            returned = nil
            putBack(m)
        }
        .task(id: task.id) { await Catalog.shared.load(store) }
        .onChange(of: draft) { suggest.update(draft, repo: task.repo.isEmpty || ["folder", "ask", "none"].contains(task.repoMode ?? "") ? nil : task.repo, commands: commands, store: store) }
        // The transcript fades out behind the top of the box instead of ending at a hard edge.
        .background {
            VStack(spacing: 0) {
                LinearGradient(colors: [Theme.bg.opacity(0), Theme.bg], startPoint: .top, endPoint: .bottom).frame(height: collapsed ? 8 : 22)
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

    private var replyToolsButton: some View {
        Button { replyToolsOpen.toggle() } label: {
            Image(systemName: replyToolsOpen ? "xmark" : mode == "bypass" ? "exclamationmark.shield" : "slider.horizontal.3")
                .font(.callout)
                .foregroundStyle(mode == "bypass" && !replyToolsOpen ? Theme.warn : Theme.muted)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(replyToolsOpen ? "Hide reply tools" : "Show reply tools")
        .accessibilityValue(Modes.label[mode] ?? mode)
    }

    private var replyActions: some View {
        HStack(alignment: .bottom, spacing: 8) {
            ZStack {
                Flow(spacing: 2, lineSpacing: 4) {
                    AttachButton(uploads: uploads)
                    if sizeClass != .compact { MicButton(text: $draft, hearing: $hearing) }
                    if !replyToolsOpen { OptionsToggle(on: $more) }
                    if more || replyToolsOpen { PromptsChip(text: $draft, commands: commands) }
                    if more || replyToolsOpen || mode != "auto" { modeChip }
                    if more || replyToolsOpen || task.accountPin != nil || !(task.modelPin ?? "").isEmpty || !(task.effort ?? "").isEmpty {
                        NextTurnChips(task: task, run: run)
                    }
                }
                .frame(height: hearing ? 0 : nil)
                .opacity(hearing ? 0 : 1)
                .accessibilityHidden(hearing)
                if hearing { DictationControls() }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button { Task { if stops { await stop() } else { await send(now: false) } } } label: {
                SendFace(ready: stops || canSend, busy: sending, stop: stops, dictating: hearing)
            }
            .buttonStyle(.plain)
            .disabled(sending || (!canSend && !stops))
            .accessibilityLabel(stops ? "Stop the task" : "Send message")
        }
    }

    /// Under the box: what went wrong, or on a Mac which key does what. The Mac keeps the line's height when
    /// there is nothing to say, so the box doesn't move when the task finishes.
    private var footnote: (String, Color)? {
        if let problem { return (problem, Theme.bad) }
        if uploads.failed { return (Uploads.failedNote, Theme.bad) }
        if uploads.busy { return ("Uploading… it can be sent once the files are up.", Theme.muted) }
        #if os(macOS)
        return (live ? "↩ sends it after the current step · ⌘↩ sends it now" : " ", Theme.muted)
        #else
        return nil
        #endif
    }

    private var modeChip: some View {
        ChipMenu(icon: Modes.icon[mode] ?? "hand.raised", text: Modes.label[mode] ?? mode, tint: mode == "bypass" ? Theme.warn : Theme.text,
                        selection: Binding(get: { mode }, set: { setMode($0, from: mode) })) {
            ForEach(Modes.all, id: \.self) { Text(Modes.label[$0] ?? $0).tag($0) }
        }
        .help("How much it may do without asking")
        .accessibilityLabel("Permission mode")
    }

    /// A message taken back before the agent had it: its words and files go ahead of anything typed since.
    private func putBack(_ m: SessionMessage) {
        putBack(m.written, m.attachments)
        typing = true
        #if os(macOS)
        // A field that takes the keyboard selects everything, and the next key would wipe it: the cursor goes after
        // the returned words instead.
        let end = (m.written as NSString).length
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(80))
            guard let field = NSApp.keyWindow?.firstResponder as? NSTextView else { return }
            field.setSelectedRange(NSRange(location: min(end, (field.string as NSString).length), length: 0))
        }
        #endif
    }

    private func putBack(_ text: String, _ files: [Attachment]) {
        // The saved draft is what the box holds, and is there even when another task has been opened since.
        let key = Drafts.task(task.id), typed = Drafts.get(key)
        let all = [text, typed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "" : typed].filter { !$0.isEmpty }.joined(separator: "\n\n")
        Drafts.set(all, for: key)
        draft = all
        uploads.add(again: files, store: store)
    }

    private func send(now: Bool) async {
        // Sent while it was being dictated: first the last words, put right.
        await Dictation.shared.finish()
        guard canSend, !sending else { return }
        switch Slash.run($draft, Slash.open(commands, store.prompts)) {
        case .ran: return
        case .stuck(let why): note(why)
        case .no: await say(trimmed, now: now)
        }
    }

    /// Send a message, with the files picked for it and, from a command, another permission mode.
    private func say(_ text: String, now: Bool = false, mode: String? = nil) async {
        let files = uploads.items.compactMap(\.file)
        guard !text.isEmpty || !files.isEmpty, uploads.settled else { return }
        // Out of the box and into the conversation right away; back in the box if it doesn't get through.
        if trimmed == text { draft = "" }
        Drafts.set(draft, for: Drafts.task(task.id))
        uploads.clear()
        replyToolsOpen = false
        if !(await post(text, now && live ? "now" : "queue", mode, files)) { putBack(text, files) }
    }

    // MARK: Commands (Commands.swift; the dashboard's are in web/commands.js)

    private var commands: [Command] {
        let first = ["btw", "changes"], vendor = task.vendorPin ?? task.vendor ?? ""
        var list = screen.filter { $0.name == "btw" }
        if live {
            list.append(Command(name: "now", says: "Send it now, not after the current step", icon: "bolt.horizontal", takes: "message", must: true) { text in Task { await say(text, now: true) } })
            list.append(Command(name: "stop", says: "Stop the task", icon: "stop.circle") { _ in Task { await stop() } })
        }
        list += screen.filter { $0.name == "changes" }
        list += Command.modes(takes: "message") { mode, text in
            if !text.isEmpty { Task { await say(text, mode: mode == "auto" ? "smart" : mode) }; return }
            setMode(mode, from: modePick ?? task.mode)
            let name = Modes.name[mode] ?? mode
            note("\(name.prefix(1).uppercased())\(name.dropFirst()) from the next turn")
        }
        let agents = catalog.agents(for: task)
        if !agents.isEmpty {
            list.append(Command(name: "agent", also: ["switch", "account"], says: "Who carries on from the next turn", icon: "arrow.triangle.branch", takes: "name", must: true, choices: {
                agents.map { Command.Choice(value: $0.id, label: $0.name) }
            }) { id in next(agents.first { $0.id == id }?.name ?? id) { try await store.setAgent(task: task.id, id) } })
        }
        if let v = catalog.vendor(vendor), !v.models.isEmpty {
            list.append(Command(name: "model", says: "The model for the next turn", icon: "cpu", takes: "name", must: true, choices: {
                (v.extra ? [] : [Command.Choice(value: "", label: "Auto model")]) + v.models.map { Command.Choice(value: $0.id, label: $0.id) }
            }) { model in next(model.isEmpty ? "Auto model" : model) { try await store.setNext(task: task.id, model: model) } })
        }
        let efforts = catalog.efforts(for: vendor)
        if !efforts.isEmpty {
            list.append(Command(name: "effort", says: "How hard it thinks from the next turn on", icon: "dial.medium", takes: "level", must: true, choices: {
                ([""] + efforts).map { Command.Choice(value: $0, label: Efforts.name($0)) }
            }) { effort in next(Efforts.name(effort)) { try await store.setNext(task: task.id, effort: effort) } })
        }
        return list + screen.filter { !first.contains($0.name) }
    }

    private func next(_ what: String, _ call: @escaping () async throws -> Void) {
        Task { if await run(call) { note("\(what) from the next turn") } }
    }

    private func take(_ item: Suggester.Item) {
        // Before the command runs: /btw hands the keyboard to the side chat.
        typing = true
        suggest.take(item, in: $draft)
    }

    private func stop() async {
        guard !sending else { return }
        sending = true
        defer { sending = false }
        _ = await run { await store.act(task.id, "cancel") }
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
    /// What came with /btw: asked as soon as the chat is there. Empty, the question is still to be typed.
    @Binding var question: String?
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
        .onChange(of: question, initial: true) {
            guard let q = question else { return }
            // Cleared a moment later: the panel that holds it is still being put up.
            Task {
                question = nil
                if q.isEmpty { typing = true } else { await ask(q) }
            }
        }
        .keyboardHome($typing)
        #if os(macOS)
        .onExitCommand(perform: close)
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

    private func ask(_ asked: String? = nil) async {
        let text = asked ?? trimmed
        guard !text.isEmpty else { return }
        // One is still on its way: this one waits in the box.
        guard !sending else { if asked != nil, trimmed.isEmpty { draft = text }; return }
        sending = true
        defer { sending = false }
        do {
            try await store.message(task: task, text: text, how: "side")
            if trimmed == text { draft = "" }
            problem = nil
        } catch {
            if trimmed.isEmpty { draft = text }
            problem = error.localizedDescription
        }
        await reload()
    }
}
