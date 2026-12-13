import SwiftUI

// Automations: tasks that start by themselves. What GET /api/automations says (schedules, chains and watchers,
// with their sentences already written by the daemon), kept in one place for the page, the sidebar row and the
// small marker on tasks an automation started.

/// What started a task: "Started by schedule: Nightly cleanup".
struct AutoOrigin: Decodable, Hashable {
    let kind: String
    let id: Int
    let name: String
    let label: String?
}

/// A saved request with the composer's choices, or (on a schedule) a chain template and its blanks.
struct AutoJob: Decodable, Hashable {
    let prompt: String?
    let repo: String?
    let cls: String?
    let vendor: String?
    let model: String?
    let mode: String?
    let template: Int?
    let values: [String: String]?
    /// The request's first line, or "Runs the chain …".
    let what: String?

    enum CodingKeys: String, CodingKey { case prompt, repo, cls = "class", vendor, model, mode, template, values, what }
}

struct AutoSpec: Decodable, Hashable {
    let type: String
    let n: Int?
    let unit: String?
    let time: String?
    let days: [Int]?
    let day: Int?
    let at: String?
}

/// One line of a schedule's or a watcher's history.
struct AutoRun: Decodable, Identifiable, Hashable {
    let id: Int
    let when: String
    let taskId: Int?
    let chainId: Int?
    let note: String
    /// The task's status now, "deleted", or chain_running / chain_stopped / chain_done / chain_cancelled.
    let status: String?
    let title: String?
}

struct AutoSchedule: Decodable, Identifiable, Hashable {
    let id: Int
    let name: String
    let spec: AutoSpec
    let job: AutoJob
    let paused: Bool
    /// active, paused or finished (a one-off that has run).
    let state: String
    /// "Every weekday at 9:00 AM · next run tomorrow 9:00 AM"
    let line: String
    let runs: [AutoRun]
}

struct AutoTemplate: Decodable, Identifiable, Hashable {
    let id: Int
    let name: String
    let steps: [AutoJob]
    /// The {{names}} to fill in when it is run.
    let blanks: [String]
}

struct AutoStep: Decodable, Identifiable, Hashable {
    let n: Int
    let prompt: String
    let repo: String?
    let cls: String?
    let vendor: String?
    let model: String?
    let mode: String?
    let taskId: Int?
    let status: String?
    /// done, running, stopped, waiting or dropped.
    let state: String
    var id: Int { n }

    enum CodingKeys: String, CodingKey { case n, prompt, repo, cls = "class", vendor, model, mode, taskId, status, state }
}

struct AutoChain: Decodable, Identifiable, Hashable {
    let id: Int
    let name: String
    /// running, stopped (a step failed, was stopped or is held), done or cancelled.
    let state: String
    let at: Int
    let origin: AutoOrigin?
    let when: String
    let steps: [AutoStep]
    let line: String
    let canContinue: Bool

    var open: Bool { state == "running" || state == "stopped" }
}

struct AutoWatcher: Decodable, Identifiable, Hashable {
    struct Seen: Decodable, Hashable {
        let checking: Bool
        let evidence: String?
    }

    let id: Int
    let name: String
    /// url or command.
    let kind: String
    let url: String?
    let contains: String?
    let failFrom: Int?
    let timeoutSec: Int?
    let repo: String?
    let command: String?
    let host: String?
    let timeoutMin: Int?
    let everyMin: Int
    let failures: Int
    let cooldownMin: Int
    let dailyCap: Int
    let job: AutoJob
    let paused: Bool
    /// unknown, ok, failing, tripped or paused.
    let status: String
    let summary: String
    let line: String
    let state: Seen
    let runs: [AutoRun]
}

struct AutoList: Decodable, Equatable {
    let now: Double
    let tz: String
    let tzLabel: String
    let graceHours: Double
    let schedules: [AutoSchedule]
    let templates: [AutoTemplate]
    let chains: [AutoChain]
    let watchers: [AutoWatcher]
    let origins: [String: AutoOrigin]

    /// The clock moves with every answer; the rest is what the views draw.
    static func == (a: AutoList, b: AutoList) -> Bool {
        a.tzLabel == b.tzLabel && a.schedules == b.schedules && a.templates == b.templates && a.chains == b.chains && a.watchers == b.watchers && a.origins == b.origins
    }
}

/// What a button's request answers: only the parts the app reads.
struct AutoAck: Decodable {
    let taskId: Int?
    let asked: String?
}

struct AutoHistory: Decodable {
    let runs: [AutoRun]
}

@MainActor
final class Automations: ObservableObject {
    static let shared = Automations()

    @Published private(set) var list: AutoList?
    /// Why the list couldn't be read, while there is none to show.
    @Published private(set) var problem: String?

    func load(_ store: Store) async {
        guard store.configured else { return }
        do {
            let got: AutoList = try await store.request("/api/automations")
            if got != list { list = got }
            problem = nil
        } catch {
            if list == nil { problem = error.localizedDescription }
        }
    }

    @discardableResult
    func send(_ store: Store, _ path: String, _ body: [String: Any] = [:]) async throws -> AutoAck {
        let ack: AutoAck = try await store.request("/api/automations/" + path, method: "POST", body: body)
        await load(store)
        return ack
    }

    func origin(of task: Int) -> AutoOrigin? { list?.origins[String(task)] }

    /// The step that starts when this task finishes, if a chain is waiting on it.
    func next(after task: Int) -> AutoStep? {
        for c in list?.chains ?? [] where c.open && c.steps.indices.contains(c.at) && c.steps[c.at].taskId == task && c.at + 1 < c.steps.count {
            return c.steps[c.at + 1]
        }
        return nil
    }
}

enum AutoText {
    static let icon = "clock.arrow.circlepath"

    static func firstLine(_ s: String, _ limit: Int = 90) -> String {
        String((s.split(separator: "\n").first.map(String.init) ?? s).prefix(limit))
    }

    /// A server's short error as a sentence: "pick a time of day" → "Pick a time of day."
    static func sentence(_ s: String) -> String {
        guard let f = s.first else { return "Something went wrong." }
        return f.uppercased() + String(s.dropFirst()) + (".!?".contains(s.last ?? " ") ? "" : ".")
    }

    /// A task status's lamp, without the task: outcome colours as in the task list.
    static func lamp(_ status: String?) -> Color {
        switch status ?? "" {
        case "merged", "deployed", "done_local", "answered", "chain_done": Theme.ok
        case "pr_open", "held", "no_changes", "chain_stopped": Theme.warn
        case "failed", "deploy_failed": Theme.bad
        case "running", "testing", "reviewing", "merging", "deploying", "chain_running": Theme.ok
        default: Theme.faint
        }
    }

    static func live(_ status: String?) -> Bool {
        ["running", "testing", "reviewing", "merging", "deploying", "chain_running"].contains(status ?? "")
    }

    static func status(_ s: String?) -> String {
        guard let s else { return "" }
        if s == "deleted" { return "deleted" }
        if s.hasPrefix("chain_") { return "Chain " + s.dropFirst(6) }
        return Names.status[s] ?? s
    }
}

/// The sidebar's Automations row, under New task. It also keeps the list fresh for the markers on tasks.
struct AutomationsRow: View {
    @EnvironmentObject var store: Store
    let selected: Bool
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 9) {
                Image(systemName: AutoText.icon).frame(width: 16)
                Text("Automations")
                Spacer()
            }
            .font(.callout.weight(.medium))
            .padding(.horizontal, 9)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(selected ? Theme.rule : Color.clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
        .task(id: store.server) {
            while !Task.isCancelled {
                await Automations.shared.load(store)
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }
}

/// In the task list: a small mark on a task an automation started.
struct AutomationBadge: View {
    @ObservedObject private var auto = Automations.shared
    let task: Int

    var body: some View {
        if let o = auto.origin(of: task) {
            Image(systemName: AutoText.icon)
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(Theme.faint)
                .padding(.top, 4)
                .help(o.label ?? "Started by \(o.kind): \(o.name)")
                .accessibilityLabel(o.label ?? "Started by \(o.kind): \(o.name)")
        }
    }
}

/// In a task's header: what started it, and what runs when it finishes.
struct AutomationMark: View {
    @ObservedObject private var auto = Automations.shared
    let task: Int

    var body: some View {
        if let o = auto.origin(of: task) {
            bit(AutoText.icon, "\(o.kind): \(String(o.name.prefix(28)))", o.label ?? "Started by \(o.kind): \(o.name)")
        }
        if let next = auto.next(after: task) {
            bit("arrow.turn.down.right", "then: \(AutoText.firstLine(next.prompt, 36))", "Runs when this task finishes")
        }
    }

    private func bit(_ icon: String, _ text: String, _ help: String) -> some View {
        HStack(spacing: 4) {
            Text("·").foregroundStyle(Theme.muted.opacity(0.5))
            Image(systemName: icon).font(.system(size: 10, weight: .medium))
            Text(text).lineLimit(1)
        }
        .fixedSize()
        .help(help)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(help)
    }
}
