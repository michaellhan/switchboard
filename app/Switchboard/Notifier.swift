import SwiftUI
import UserNotifications

/// Local notifications for a task that finished or needs an OK while the app isn't in front. They come from the
/// app's own polling, so only while it is running: nothing is pushed.
@MainActor
final class Notifier: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    static let shared = Notifier()

    /// The task whose notification was just tapped; RootView opens it.
    @Published var opened: Int?
    /// What the system says: nil until it has been asked.
    @Published private(set) var status: UNAuthorizationStatus?
    /// The Settings switch as last set; nil when it never was (then it is on once notifications are allowed).
    @Published private var wanted: Bool? = UserDefaults.standard.object(forKey: Notifier.key) as? Bool

    private static let key = "notify"
    private var statuses: [Int: String] = [:]
    private var approvals: Set<Int> = []
    private var questions: Set<Int> = []
    private var primed = false

    private var allowed: Bool { status == .authorized || status == .provisional }
    /// Notifications were refused for the app; only the system's settings can change that.
    var refused: Bool { status == .denied }
    var on: Bool { allowed && (wanted ?? true) }

    func start() {
        UNUserNotificationCenter.current().delegate = self
        Task { await read() }
    }

    private func read() async {
        status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    /// The Settings switch. Turning it on asks for permission the first time.
    func set(_ value: Bool) async {
        wanted = value
        UserDefaults.standard.set(value, forKey: Self.key)
        guard value else { return }
        await read()
        if status == .notDetermined {
            _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
            await read()
        }
        // Refused: the switch goes back off, and Settings says where to allow it.
        if !allowed {
            wanted = false
            UserDefaults.standard.set(false, forKey: Self.key)
        }
    }

    /// Forget what was seen: the server changed.
    func reset() {
        statuses = [:]
        approvals = []
        questions = []
        primed = false
    }

    private var inFront: Bool {
        #if os(macOS)
        NSApplication.shared.isActive
        #else
        UIApplication.shared.applicationState == .active
        #endif
    }

    /// Compare a fresh task list with the last one, and say what finished or now needs an OK.
    func watch(_ resp: TasksResp, state: StateResp?) {
        defer {
            for t in resp.tasks { statuses[t.id] = t.status }
            approvals = Set(resp.approvals.map(\.id))
            questions = Set(resp.questions.map(\.id))
            primed = true
        }
        guard primed, on, !inFront else { return }
        for t in resp.tasks {
            guard let was = statuses[t.id], TaskItem.live.contains(was), !t.isLive, t.status != "cancelled" else { continue }
            var body = Names.status[t.status] ?? t.status
            if !t.repo.isEmpty { body += " · " + t.repo }
            post(id: "task-\(t.id)-\(t.status)-\(Int(t.updatedAt))", title: String(t.title.prefix(120)), body: body, task: t.id)
        }
        for a in resp.approvals where !approvals.contains(a.id) {
            post(id: "approval-\(a.id)", title: "\(Names.vendor(a.vendor, state)) needs your OK", body: String(a.summary.prefix(240)), task: a.task_id)
        }
        for q in resp.questions where !questions.contains(q.id) {
            post(id: "question-\(q.id)", title: "\(q.vendor.isEmpty ? "The agent" : Names.vendor(q.vendor, state)) has a question", body: String((q.questions.first?.question ?? "").prefix(240)), task: q.task_id)
        }
    }

    private func post(id: String, title: String, body: String, task: Int) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.userInfo = ["task": task]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    // MARK: UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard let task = response.notification.request.content.userInfo["task"] as? Int else { return }
        await MainActor.run { self.opened = task }
    }
}
