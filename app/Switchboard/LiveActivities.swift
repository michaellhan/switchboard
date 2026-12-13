#if os(iOS)
import ActivityKit
import UIKit

/// Live Activities for running tasks: one for each task that was started from this phone or is open on it. The
/// app starts it, keeps it up to date from its own polling, and ends it with the outcome when the task
/// finishes. Each activity's push token goes to the daemon, which updates it while the app is suspended.
@MainActor
final class LiveActivities {
    static let shared = LiveActivities()
    private typealias Live = Activity<TaskActivityAttributes>

    /// At most this many at once: the system keeps only a few, and the newest tasks matter most.
    private static let most = 3
    /// How long a finished task's outcome stays on the lock screen.
    private static let linger: TimeInterval = 4 * 60

    /// When each task's screen last read its log: within a few seconds means it is open.
    private var seen: [Int: Date] = [:]
    /// What each task is doing, as its screen last read it.
    private var steps: [Int: String] = [:]
    /// When a task that had finished was set going again from here.
    private var again: [Int: Double] = [:]
    /// Tasks that have had their activity in this run of work. One that was swiped away isn't put back.
    private var had: Set<Int> = []
    /// Activities whose push token is being listened for, by the activity's id.
    private var listening: [String: Task<Void, Never>] = [:]
    private var working = false

    private func current() -> [Live] { Live.activities.filter { $0.activityState == .active || $0.activityState == .stale } }

    /// Activities left from the app's last run: keep sending their tokens, and don't start a second one.
    func adopt() {
        for a in current() {
            had.insert(a.attributes.taskId)
            listen(a)
        }
    }

    func started(_ task: Int) {
        SBShared.started(task)
        // A task that ran before counts its time from now, not from when it was first asked.
        again[task] = Date().timeIntervalSince1970
        had.remove(task)
    }

    func viewed(_ d: TaskDetail) {
        let id = d.task.id
        seen[id] = Date()
        guard d.task.isLive else { return steps[id] = nil }
        if let doing = d.todos.first(where: \.doing)?.text, !doing.isEmpty {
            steps[id] = String(doing.prefix(120))
        } else if let last = d.events.last(where: { $0.kind == "tool" || $0.kind == "step" }) {
            let s = Step(last)
            let line = s.kind == .cmd ? "$ " + s.text : [s.who, s.text].filter { !$0.isEmpty }.joined(separator: " ")
            if !line.isEmpty { steps[id] = String(line.prefix(120)) }
        }
    }

    /// A fresh task list: start, update and end activities to match it.
    func update(_ resp: TasksResp) {
        guard !working else { return }
        working = true
        Task {
            await sync(resp)
            working = false
        }
    }

    private func sync(_ resp: TasksResp) async {
        let tasks = Dictionary(resp.tasks.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let waiting = Set(resp.approvals.map(\.task_id))
        let now = Date()

        for a in current() {
            let id = a.attributes.taskId
            listen(a)
            guard let t = tasks[id] else {
                // Too old to be on the first page, or deleted: nothing more will be said about it.
                await a.end(nil, dismissalPolicy: .immediate)
                await Self.tell("/api/devices/activity/end", ["taskId": id])
                continue
            }
            var state = self.state(t, startedAt: a.attributes.startedAt, waiting: waiting.contains(id))
            if t.isLive {
                // The time it was written is not a reason to send it again.
                state.updatedAt = a.content.state.updatedAt
                guard state != a.content.state || a.activityState == .stale else { continue }
                state.updatedAt = t.updatedAt
                await a.update(ActivityContent(state: state, staleDate: now.addingTimeInterval(30 * 60)))
            } else {
                await a.end(ActivityContent(state: state, staleDate: nil), dismissalPolicy: .after(now.addingTimeInterval(Self.linger)))
                await Self.tell("/api/devices/activity/end", ["taskId": id])
            }
        }

        for (id, t) in tasks where !t.isLive {
            had.remove(id)
            steps[id] = nil
            // A message sent a moment ago may not have set the task going yet.
            if let at = again[id], now.timeIntervalSince1970 - at > 120 { again[id] = nil }
        }
        listening = listening.filter { id, job in
            if Live.activities.contains(where: { $0.id == id && ($0.activityState == .active || $0.activityState == .stale) }) { return true }
            job.cancel()
            return false
        }

        // Starting one is only allowed while the app is on screen.
        guard ActivityAuthorizationInfo().areActivitiesEnabled, UIApplication.shared.applicationState == .active else { return }
        let mine = Set(SBShared.mine)
        var count = current().count
        for t in resp.tasks.sorted(by: { $0.id > $1.id }) where t.isLive && !had.contains(t.id) {
            guard count < Self.most else { break }
            let open = seen[t.id].map { now.timeIntervalSince($0) < 15 } ?? false
            guard mine.contains(t.id) || open else { continue }
            if start(t, waiting: waiting.contains(t.id)) { count += 1 }
        }
    }

    private func state(_ t: TaskItem, startedAt: Double, waiting: Bool) -> TaskActivityAttributes.ContentState {
        .init(status: t.status, title: String(t.title.prefix(120)),
              step: !t.isLive ? nil : waiting ? "Waiting for your OK" : steps[t.id],
              startedAt: startedAt, updatedAt: t.updatedAt)
    }

    private func start(_ t: TaskItem, waiting: Bool) -> Bool {
        had.insert(t.id)
        // An outcome still showing from this task's last run makes way for the new one.
        for old in Live.activities where old.attributes.taskId == t.id {
            Task { await old.end(nil, dismissalPolicy: .immediate) }
        }
        let began = again[t.id] ?? t.createdAt
        let attributes = TaskActivityAttributes(taskId: t.id, title: String(t.title.prefix(120)), startedAt: began)
        let content = ActivityContent(state: state(t, startedAt: began, waiting: waiting), staleDate: Date().addingTimeInterval(30 * 60))
        // With a push token the daemon can update it while the app is suspended. Without the push entitlement
        // that request is refused, and the activity then lives on the app's polling alone.
        guard let a = (try? Live.request(attributes: attributes, content: content, pushType: .token))
            ?? (try? Live.request(attributes: attributes, content: content, pushType: nil))
        else { return false }
        listen(a)
        return true
    }

    /// Send the activity's push token to the daemon, now and whenever the system changes it.
    private func listen(_ a: Live) {
        guard listening[a.id] == nil else { return }
        let task = a.attributes.taskId
        listening[a.id] = Task {
            for await token in a.pushTokenUpdates {
                await Self.tell("/api/devices/activity", ["taskId": task, "token": token.map { String(format: "%02x", $0) }.joined()])
            }
        }
    }

    /// A daemon without these routes answers 404, and one that can't be reached will hear the token next time: neither matters here.
    private static func tell(_ path: String, _ body: [String: Any]) async {
        guard let client = try? SBClient.paired() else { return }
        _ = try? await client.post(path, body)
    }
}
#endif
