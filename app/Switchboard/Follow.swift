import SwiftUI

// Following a task as it happens (the daemon's side is src/features/follow.ts, the dashboard's web/follow.js):
// the answer as it is being written, the model's reasoning folded into a line, and the pictures the agent shows.

/// What the daemon says is being written in a task right now.
struct LiveText: Decodable, Equatable {
    /// Changes whenever anything below would.
    var v = ""
    /// Which message this is; it goes up with each new one.
    var seq = 0
    /// The message so far; empty when none is being written.
    var text = ""
    /// The model is reasoning.
    var thinking = false
    /// The task's last log line when this message began: the finished message comes after it.
    var base = 0
    /// The task's last log line now.
    var last = 0
}

extension Store {
    /// The message being written. The daemon holds the request until that changes, or `wait` seconds pass.
    func liveText(_ task: Int, seen v: String, wait: Int = 10) async throws -> LiveText {
        let seen = v.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
        return try await request("/api/tasks/\(task)/live?v=\(seen)&wait=\(wait)")
    }
}

/// Follows the open task's answer as it is written and puts it at the end of the log the conversation is drawn from. When
/// the finished message arrives it takes the growing one's place, so nothing blinks and nothing shows twice.
@MainActor
final class LiveFeed: ObservableObject {
    @Published private(set) var now = LiveText()
    /// Finished messages that took a growing one's place: log line → the block it is drawn as.
    private var adopted: [Int: String] = [:]
    /// The daemon has no such route (an older one): the task is followed by its log alone, as before.
    private var off = false

    /// Runs while the task is live. `seen` is the last log line on screen; `reload` fetches what is missing.
    func follow(_ task: Int, live: Bool, store: Store, seen: () -> Int, reload: () async -> Void) async {
        guard live, !off else {
            if !now.text.isEmpty || now.thinking { now = LiveText(v: now.v, last: now.last) }
            return
        }
        while !Task.isCancelled {
            let asked = Date()
            do {
                let s = try await store.liveText(task, seen: now.v)
                if Task.isCancelled { return }
                if s.v == now.v {
                    // Held open by the daemon this takes seconds; an answer that comes straight back is not asked for again at once.
                    if Date().timeIntervalSince(asked) < 0.3 { try? await Task.sleep(for: .seconds(1)) }
                    continue
                }
                // The log first, so a finished message is on screen before its growing copy goes.
                if s.last > seen() { await reload() }
                now = s
            } catch {
                if Task.isCancelled { return }
                if (error as? APIError)?.message == "not found" {
                    off = true
                    return
                }
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    /// The log with the message being written as its last line, so it is placed like any other: along the way it
    /// is part of the process, and once it is long enough to be the answer it grows in its place.
    func log(_ events: [TaskEvent], task t: TaskItem) -> [TaskEvent] {
        guard !now.text.isEmpty else { return events }
        if let done = events.first(where: { $0.kind == "text" && $0.id > now.base }) {
            adopted[done.id] = "s\(now.seq)"
            return events
        }
        return t.isLive ? events + [TaskEvent(growing: now.text, at: events.last?.at ?? t.createdAt)] : events
    }

    /// The block a message is drawn as.
    func ident(_ e: TaskEvent) -> String { e.growing ? "s\(now.seq)" : adopted[e.id] ?? "e\(e.id)" }
}

/// The model's reasoning: one quiet line, "Thought for 12s", that opens onto what it thought. Shut until it
/// is asked for. When the vendor gives no text (Codex keeps its reasoning to itself) it is only the line.
struct ThoughtRow: View {
    let step: Step
    @State private var open = false
    @State private var over = false
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        if step.text.isEmpty {
            Text(label).font(.system(size: 13)).foregroundStyle(Theme.muted)
        } else {
            VStack(alignment: .leading, spacing: 0) {
                Button {
                    withAnimation(still ? nil : .easeOut(duration: 0.15)) { open.toggle() }
                } label: {
                    HStack(spacing: 6) {
                        Text(label).lineLimit(1)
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
                    Text(step.text)
                        .font(.system(size: 13))
                        .lineSpacing(2)
                        .foregroundStyle(Theme.muted)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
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
        guard step.secs >= 1 else { return AttributedString("Thought for a moment") }
        var strong = AttributedString(When.took(step.secs))
        strong.swiftUI.foregroundColor = Theme.text
        strong.swiftUI.font = .system(size: 13, weight: .medium)
        return AttributedString("Thought for ") + strong
    }
}

/// Pictures the agent saved for the user to see: on its side of the conversation, opening in Quick Look
/// like the pictures the user sends.
struct ShownPictures: View {
    let text: String
    let files: [Attachment]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !text.isEmpty { Markdown(text: text).equatable() }
            AttachmentStrip(files: files).frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
