import SwiftUI
import UserNotifications

/// The category of a notification that asks for an OK, and its two buttons. The daemon's pushes use the same names.
enum Ask {
    static let category = "APPROVAL", allow = "ALLOW", deny = "DENY"
}

/// Notifications for a task that finished or needs an OK. With Apple push set up (Push.swift) the daemon sends
/// them, whether or not the app is running. Without it they are local, from the app's own polling, so only while it
/// is running and another app is in front. Either kind opens its task when tapped, and one that asks for an OK
/// carries Allow and Deny.
@MainActor
final class Notifier: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    static let shared = Notifier()

    /// The task, and the question or approval in it, whose notification was just tapped; RootView opens it.
    @Published var opened: Spot?
    /// What the system says: nil until it has been asked.
    @Published private(set) var status: UNAuthorizationStatus?
    /// The Settings switch as last set; nil when it never was (then it is on once notifications are allowed).
    @Published private var wanted: Bool? = UserDefaults.standard.object(forKey: Notifier.key) as? Bool

    private static let key = "notify", badgeKey = "badgeRequested"
    private var statuses: [Int: String] = [:]
    private var approvals: Set<Int> = []
    private var questions: Set<Int> = []
    private var primed = false
    private var lastBadge: Int?

    private var allowed: Bool { status == .authorized || status == .provisional }
    /// Notifications were refused for the app; only the system's settings can change that.
    var refused: Bool { status == .denied }
    var on: Bool { allowed && (wanted ?? true) }

    func start() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        // Deny works from the lock screen as it is. Allow lets an agent do something, so a locked device has to be
        // unlocked first; it is answered without opening the app.
        center.setNotificationCategories([UNNotificationCategory(identifier: Ask.category, actions: [
            UNNotificationAction(identifier: Ask.allow, title: "Allow", options: [.authenticationRequired]),
            UNNotificationAction(identifier: Ask.deny, title: "Deny", options: []),
        ], intentIdentifiers: [])])
        Task { await read() }
    }

    /// Ask the system again whether notifications are allowed, and say whether they are on.
    func recheck() async -> Bool {
        await read()
        return on
    }

    private func read() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        let now = settings.authorizationStatus
        if now != status { status = now }
        // Existing installs granted [.alert, .sound] before .badge was added; request .badge once so app icon badges work.
        if (now == .authorized || now == .provisional),
           settings.badgeSetting != .enabled,
           (wanted ?? true),
           !UserDefaults.standard.bool(forKey: Self.badgeKey) {
            UserDefaults.standard.set(true, forKey: Self.badgeKey)
            _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        }
    }

    /// The Settings switch. Turning it on asks for permission the first time.
    func set(_ value: Bool) async {
        wanted = value
        UserDefaults.standard.set(value, forKey: Self.key)
        // Push follows the switch: the daemon gets this device's token, or forgets it.
        defer { Task { await PushCenter.shared.sync() } }
        guard value else {
            syncBadge(0)
            return
        }
        await read()
        if status == .notDetermined {
            UserDefaults.standard.set(true, forKey: Self.badgeKey)
            _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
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
        syncBadge(0)
    }

    private func syncBadge(_ count: Int) {
        guard count != lastBadge else { return }
        lastBadge = count
        Task { try? await UNUserNotificationCenter.current().setBadgeCount(count) }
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
        syncBadge(on ? resp.approvals.count + resp.questions.count : 0)
        defer {
            for t in resp.tasks { statuses[t.id] = t.status }
            approvals = Set(resp.approvals.map(\.id))
            questions = Set(resp.questions.map(\.id))
            primed = true
        }
        // When the daemon pushes to this device it has already said so: once is enough.
        guard primed, on, !inFront, !PushCenter.shared.live else { return }
        for t in resp.tasks {
            guard let was = statuses[t.id], TaskItem.live.contains(was), !t.isLive, t.status != "cancelled" else { continue }
            var body = Names.status[t.status] ?? t.status
            if !t.repo.isEmpty { body += " · " + t.repo }
            post(id: "task-\(t.id)-\(t.status)-\(Int(t.updatedAt))", title: String(t.title.prefix(120)), body: body, task: t.id)
        }
        for a in resp.approvals where !approvals.contains(a.id) {
            post(id: "approval-\(a.id)", title: "\(Names.vendor(a.vendor, state)) needs your OK", body: String(a.summary.prefix(240)), task: a.task_id, approval: a.id)
        }
        for q in resp.questions where !questions.contains(q.id) {
            post(id: "question-\(q.id)", title: "\(q.vendor.isEmpty ? "The agent" : Names.vendor(q.vendor, state)) has a question", body: String((q.questions.first?.question ?? "").prefix(240)), task: q.task_id, question: q.id)
        }
    }

    private func post(id: String, title: String, body: String, task: Int?, approval: Int? = nil, question: Int? = nil) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        var info: [String: Any] = [:]
        if let task { info["task"] = task }
        if let question { info["question"] = question }
        if let approval {
            info["approval"] = approval
            content.categoryIdentifier = Ask.category
        }
        content.userInfo = info
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    /// A short notice of the app's own, such as an answer that didn't get through.
    func say(id: String, title: String, body: String, task: Int?) {
        post(id: id, title: title, body: body, task: task)
    }

    // MARK: UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        // The app is in front. Its own notices, a request for an OK and a test are shown; a pushed "task finished"
        // is already on screen in the list, so it goes to Notification Center without a banner or a sound.
        let request = notification.request, info = request.content.userInfo
        let pushed = request.trigger is UNPushNotificationTrigger
        if pushed, info["approval"] == nil, info["test"] == nil { return [.list] }
        return [.banner, .list, .sound]
    }

    // With the completion handler, not async: UIKit insists that it is called on the main thread, and Swift calls the
    // async version's from wherever the function ended, which crashed the app on every tap.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo, action = response.actionIdentifier
        let task = (info["task"] as? NSNumber)?.intValue, approval = (info["approval"] as? NSNumber)?.intValue
        let question = (info["question"] as? NSNumber)?.intValue
        Task { @MainActor in
            switch action {
            case Ask.allow, Ask.deny:
                #if os(iOS)
                if action == Ask.allow, let task { self.opened = Spot(task: task, question: question, approval: approval) }
                #endif
                if let approval { await ApprovalAnswer.send(approval, allow: action == Ask.allow, task: task) }
            case UNNotificationDefaultActionIdentifier:
                if let task { self.opened = Spot(task: task, question: question, approval: approval) }
            default:
                break
            }
            done()
        }
    }
}
