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
    /// It has a Copy button of its own already.
    var copies = false
    var toggle: () -> Void = {}
    @State private var over = false

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            if !files.isEmpty {
                AttachmentStrip(files: files)
                    .frame(maxWidth: width, alignment: .trailing)
                    .padding(.bottom, text.isEmpty ? 0 : 2)
            }
            if !text.isEmpty {
                HStack(alignment: .top, spacing: 4) {
                    #if os(macOS)
                    if !copies { CopyMark(what: "Copy message") { Clipboard.copy(text) }.opacity(over ? 1 : 0).padding(.top, 5) }
                    #endif
                    words
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .frame(maxHeight: shut == true ? 190 : nil, alignment: .top)
                        .background(Theme.text.opacity(0.06))
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Theme.text.opacity(0.06), lineWidth: 1))
                        .mask {
                            VStack(spacing: 0) {
                                Rectangle()
                                if shut == true {
                                    LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: 48)
                                }
                            }
                        }
                }
                .frame(maxWidth: width + (copies ? 0 : CopyMark.room), alignment: .trailing)
            }
            if let shut {
                Button(action: toggle) {
                    Text(shut ? "Show more" : "Show less")
                        .font(.ui(13, weight: .medium))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 2)
                        .roomToTap()
                }
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .onPointer { over = $0 }
    }

    /// Cut short it is only a glimpse; whole, any of it can be selected.
    @ViewBuilder private var words: some View {
        if shut == true {
            Text(text)
                .font(Theme.prose)
                .lineSpacing(5 * Zoom.shared.scale)
                .fixedSize(horizontal: false, vertical: true)
                .contextMenu { CopyButton(text: text) }
        } else {
            Markdown(text: text, typed: true).equatable()
        }
    }
}

/// "Copy" in a message's context menu.
struct CopyButton: View {
    let text: String

    var body: some View {
        Button { Clipboard.copy(text) } label: { Label("Copy", systemImage: "doc.on.doc") }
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
        .font(.ui(13))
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
                    HStack(spacing: 7) {
                        line
                        Image(systemName: "chevron.right")
                            .font(.ui(9.5, weight: .semibold))
                            .rotationEffect(.degrees(open ? 90 : 0))
                            .opacity(open || over ? 0.9 : 0.45)
                            .animation(.easeOut(duration: 0.15), value: open)
                    }
                    .foregroundStyle(over || open ? Theme.text : Theme.muted)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .background(over ? Theme.surface2 : Theme.surface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(open ? Theme.faint.opacity(0.6) : Theme.rule, lineWidth: 1))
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
                        .padding(.leading, 12)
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
            .font(.ui(13))
            .foregroundStyle(Theme.muted)
        } else {
            Text(label).font(.ui(13)).lineLimit(1).truncationMode(.tail)
        }
    }

    private var label: AttributedString {
        var strong = AttributedString(process.strong)
        strong.swiftUI.foregroundColor = Theme.text
        strong.swiftUI.font = .ui(13, weight: .medium)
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
                .font(.ui(12.5, weight: .semibold))
            }
            Markdown(text: answer.text).equatable()
            HStack(alignment: .center, spacing: 8) {
                if let now = answer.now {
                    DoingLabel(now: now)
                } else if !answer.foot.isEmpty {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Lamp(color: outcome, size: 7)
                        Text(answer.foot).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    }
                }
                copy
            }
            .font(.ui(13))
            .foregroundStyle(Theme.muted)
            .padding(.top, 2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Copies it formatted; the arrow beside it has the markdown.
    private var copy: some View {
        HStack(spacing: 0) {
            Button {
                Clipboard.copy(markdown: answer.text)
                copied = true
                Task {
                    try? await Task.sleep(for: .seconds(1.4))
                    copied = false
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.ui(11, weight: .medium)).frame(width: 14)
                    Text(copied ? "Copied" : "Copy")
                }
            }
            .buttonStyle(GhostButton(height: 26))
            .help("Copy this answer, formatted")
            Menu {
                Button("Copy") { Clipboard.copy(markdown: answer.text) }
                Button("Copy as Markdown") { Clipboard.copy(answer.text) }
                Button("Copy as Plain Text") { Clipboard.copy(Copied(parts: Part.parse(answer.text)).plain) }
            } label: {
                Image(systemName: "chevron.down")
                    .font(.ui(9, weight: .semibold))
                    .foregroundStyle(Theme.muted)
                    .frame(width: 20, height: 26)
                    #if os(iOS)
                    .frame(width: 36, height: 44)
                    #endif
                    .contentShape(Rectangle())
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            .menuIndicator(.hidden)
            .fixedSize()
            .accessibilityLabel("More ways to copy")
        }
        .padding(.leading, answer.now == nil && answer.foot.isEmpty ? -9 : 0)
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
                            Text(When.took(work.took)).font(.ui(12)).monospacedDigit().fixedSize()
                        }
                        Image(systemName: "chevron.right")
                            .font(.ui(9, weight: .semibold))
                            .rotationEffect(.degrees(open ? 90 : 0))
                            .opacity(open || over ? 1 : 0.45)
                    }
                    .font(.ui(13))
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
        strong.swiftUI.font = .ui(13, weight: .medium)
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
                .font(.ui(13))
                .foregroundStyle(Theme.muted)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        case .ask:
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "exclamationmark.triangle").font(.ui(11)).frame(width: 14)
                Text(step.text).fixedSize(horizontal: false, vertical: true)
            }
            .font(.ui(13))
            .foregroundStyle(Theme.warn)
        case .think:
            ThoughtRow(step: step)
        default:
            HStack(spacing: 8) {
                Image(systemName: symbol).font(.ui(step.icon == .dot ? 4 : 11)).frame(width: 14, height: 14)
                if !step.who.isEmpty {
                    Text(step.who).fontWeight(.medium).foregroundStyle(Theme.text).lineLimit(1).layoutPriority(1)
                }
                Text(step.text).font(.ui(12, design: .monospaced)).lineLimit(1).truncationMode(.tail)
                if !step.bad.isEmpty {
                    Text(step.bad).font(.ui(12)).foregroundStyle(Theme.bad).fixedSize()
                }
            }
            .font(.ui(13))
            .foregroundStyle(Theme.muted)
            .help(step.full)
            .contextMenu { CopyButton(text: step.full) }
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
        time.swiftUI.font = .ui(12).monospacedDigit()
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
        .font(.ui(12))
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
                Text(message.place(in: task)).font(.ui(13)).foregroundStyle(Theme.muted).padding(.horizontal, 8)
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
        Button(action: action) { Image(systemName: name).font(.ui(12, weight: .medium)).frame(width: 14) }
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
    /// The options sheet, which has the choices on a phone.
    @State private var options = false
    /// The files picked for this message.
    @StateObject private var uploads = Uploads()
    @StateObject private var suggest = Suggester()
    @ObservedObject private var catalog = Catalog.shared
    /// A drag with files is over the box.
    @State private var dropping = false
    /// The microphone is on.
    @State private var hearing = false
    @ObservedObject private var dictation = Dictation.shared
    @FocusState private var typing: Bool

    private var live: Bool { task.isLive }
    private var trimmed: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
    /// While it works and the box is empty, the button stops the task; a message later picks the session back up.
    private var stops: Bool { live && !hearing && trimmed.isEmpty && uploads.isEmpty }
    /// There is text or a file to send, and every file is up.
    private var canSend: Bool { (!trimmed.isEmpty || !uploads.ids.isEmpty) && uploads.settled }

    private var mode: String { modePick ?? task.mode }
    private var collapsed: Bool {
        sizeClass == .compact && !live && !typing && !hearing && !dropping && draft.isEmpty && uploads.isEmpty
    }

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
                        .newlineKeys()
                        #if os(macOS)
                        .onSubmit {
                            typing = true
                            // Return takes the highlighted suggestion before it sends anything.
                            if let item = suggest.picked { take(item) } else { Task { await send(now: false) } }
                        }
                        #endif
                    // On a phone the microphone is always here, one tap away, and stays put while held to talk.
                    if sizeClass == .compact {
                        let hideMic = hearing && !dictation.holding
                        MicButton(text: $draft, hearing: $hearing, brief: true)
                            .frame(width: hideMic ? 0 : nil, height: hideMic ? 0 : nil)
                            .clipped()
                            .opacity(hideMic ? 0 : 1)
                            .allowsHitTesting(!hideMic)
                    }
                    if collapsed { replyToolsButton }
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
            #else
            .toolbar {
                // Not on a phone, where it floats over the send button: swiping the conversation down hides the keyboard.
                if sizeClass != .compact {
                    ToolbarItemGroup(placement: .keyboard) {
                        Spacer()
                        Button { typing = false } label: {
                            Image(systemName: "keyboard.chevron.compact.down")
                                .font(.ui(15, weight: .medium))
                        }
                        .accessibilityLabel("Hide keyboard")
                    }
                }
            }
            #endif
            if let (text, tint) = footnote {
                Text(text)
                    .font(.ui(12))
                    .foregroundStyle(tint)
                    .lineLimit(2)
                    .frame(minHeight: 18, alignment: .leading)
                    .padding(.horizontal, 4)
                    .padding(.top, 8)
            }
        }
        .frame(maxWidth: Theme.column)
        .padding(.horizontal, sizeClass == .compact ? 16 : 24)
        .padding(.top, collapsed ? 8 : 22)
        .padding(.bottom, collapsed ? 6 : 12)
        .frame(maxWidth: .infinity)
        .sheet(isPresented: $options) {
            OptionsSheet {
                modeChip
                NextTurnChips(task: task, run: run)
            } lead: { PromptsChip(text: $draft, commands: commands) }
                .environmentObject(store)
        }
        .onChange(of: draft) { options = false }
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
        Button { options = true } label: {
            Image(systemName: mode == "bypass" ? "exclamationmark.shield" : "slider.horizontal.3")
                .font(.ui(.callout))
                .foregroundStyle(mode == "bypass" ? Theme.warn : Theme.muted)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Options")
        .accessibilityValue(Modes.label[mode] ?? mode)
    }

    /// What was changed from its default, for the phone's Options button.
    private var changed: [String] {
        var out: [String] = []
        if mode != "auto" { out.append(mode == "bypass" ? "Bypass" : Modes.label[mode] ?? mode) }
        if let m = task.modelPin, !m.isEmpty { out.append(m) }
        if let e = task.effort, !e.isEmpty { out.append(Efforts.name(e)) }
        return out
    }

    private var replyActions: some View {
        HStack(alignment: .bottom, spacing: 8) {
            ZStack {
                Group {
                    if sizeClass == .compact {
                        HStack(spacing: 2) {
                            AttachButton(uploads: uploads)
                            OptionsButton(changed: changed, warn: mode == "bypass") { typing = false; options = true }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                Flow(spacing: 2, lineSpacing: 4) {
                    AttachButton(uploads: uploads)
                    OptionsToggle(on: $more)
                    if more { PromptsChip(text: $draft, commands: commands) }
                    if more || mode != "auto" { modeChip }
                    if more || task.accountPin != nil || !(task.modelPin ?? "").isEmpty || !(task.effort ?? "").isEmpty {
                        NextTurnChips(task: task, run: run)
                    }
                }
                    }
                }
                .frame(height: hearing ? 0 : nil)
                .clipped()
                .opacity(hearing ? 0 : 1)
                .allowsHitTesting(!hearing)
                .accessibilityHidden(hearing)
                if hearing { DictationControls() }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            // Off a phone the microphone sits round beside the send button, where it is easy to find.
            if sizeClass != .compact {
                let hideMic = hearing && !dictation.holding
                MicButton(text: $draft, hearing: $hearing, prominent: true, size: SendFace.size + 6)
                    .frame(width: hideMic ? 0 : nil, height: hideMic ? 0 : nil)
                    .clipped()
                    .opacity(hideMic ? 0 : 1)
                    .allowsHitTesting(!hideMic)
            }
            Button { Task { if stops { await stop() } else { await send(now: false) } } } label: {
                SendFace(ready: stops || canSend, busy: sending, stop: stops)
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
        ChipMenu("Permissions", icon: Modes.icon[mode] ?? "hand.raised", text: Modes.label[mode] ?? mode, tint: mode == "bypass" ? Theme.warn : Theme.text,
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
        guard !sending else { return }
        sending = true
        defer { sending = false }
        // Sent while it was being dictated: lock the button right away, wait for the last words, then send.
        await Dictation.shared.finish()
        guard canSend else { return }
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
                Text("Side chat").font(.ui(15, weight: .semibold)).frame(maxWidth: .infinity, alignment: .leading)
                Button(action: close) { Image(systemName: "xmark").font(.ui(11, weight: .semibold)) }
                    .buttonStyle(GhostButton())
                    .accessibilityLabel("Close side chat")
            }
            .padding(.leading, 18)
            .padding(.trailing, 10)
            .padding(.top, 12)
            .padding(.bottom, 10)
            Text("Answered from a copy of this session. The task doesn't see it, and nothing gets changed.")
                .font(.ui(12.5))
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
                        .font(.ui(13.5))
                        .foregroundStyle(Theme.muted)
                    }
                    ForEach(messages) { m in
                        Bubble(text: m.text, width: column * 0.88)
                        if let answer = m.answer {
                            Markdown(text: answer).equatable()
                        } else if m.state == "dropped" {
                            Text("No answer came back. Ask again.").font(.ui(13)).foregroundStyle(Theme.muted)
                        } else {
                            HStack(spacing: 8) {
                                Shimmer("Thinking")
                                Elapsed(since: m.at)
                            }
                            .font(.ui(13))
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
                    .newlineKeys()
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
                Text(problem).font(.ui(12)).foregroundStyle(Theme.bad).padding(.horizontal, 4)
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
