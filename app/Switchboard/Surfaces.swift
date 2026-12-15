import Combine
import SwiftUI
import WidgetKit

// The app's side of everything outside its window: the share sheet, the widgets, the Live Activity and the Mac's
// menu bar item. They run in their own processes (or with the window closed), so the app keeps them supplied:
// the server address and token go into the app group whenever they change, and each poll leaves a picture of
// what is running for the widgets.

extension Store {
    /// The one store. The menu bar item and the Live Activities reach it without a view to hand it to them.
    static let shared = Store()
}

/// A task opened from outside its window (a notification, a widget, the Live Activity): land on what it waits for,
/// the question or approval named here or else whichever is waiting, and with nothing waiting on its latest message.
struct Spot: Equatable {
    let task: Int
    var question: Int?
    var approval: Int?
    private let at = Date() // the same notification twice is two taps

    init(task: Int, question: Int? = nil, approval: Int? = nil) {
        self.task = task
        self.question = question
        self.approval = approval
    }
}

/// The question ("q12") or approval ("a5") a tap just landed on: its card is ringed for a moment.
private struct LandedKey: EnvironmentKey { static let defaultValue: String? = nil }
extension EnvironmentValues {
    var landed: String? {
        get { self[LandedKey.self] }
        set { self[LandedKey.self] = newValue }
    }
}

/// Scrolls a card ("q12") back to its top when what it shows changes; the sidebar's list sets it.
private struct ShowCardKey: EnvironmentKey { static let defaultValue: @MainActor (String) -> Void = { _ in } }
extension EnvironmentValues {
    var showCard: @MainActor (String) -> Void {
        get { self[ShowCardKey.self] }
        set { self[ShowCardKey.self] = newValue }
    }
}

/// The ring itself.
private struct LandingRing: ViewModifier {
    @Environment(\.landed) private var landed
    let id: String
    func body(content: Content) -> some View {
        content.overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(Theme.warn, lineWidth: 2)
                .opacity(landed == id ? 1 : 0)
                .animation(.easeOut(duration: 0.3), value: landed)
                .allowsHitTesting(false)
        }
    }
}
extension View {
    func landingRing(_ id: String) -> some View { modifier(LandingRing(id: id)) }
}

/// Where a link, a widget or the menu bar item asks the window to go. RootView follows it.
@MainActor
final class Nav: ObservableObject {
    static let shared = Nav()
    @Published var want: Route?
    /// Where in its conversation a task was just opened at; TaskDetailView goes there and clears it.
    @Published var spot: Spot?

    /// Follows switchboard://task/12, switchboard://new, switchboard://quota and switchboard://open. False for
    /// any other link (a pairing link is the store's to read).
    func open(_ url: URL) -> Bool {
        guard let target = SBLink.target(url) else { return false }
        switch target {
        case .task(let id):
            spot = Spot(task: id)
            want = .task(id)
        case .compose: want = .compose
        case .quota: want = .quota
        case .open: break
        }
        return true
    }
}

@MainActor
final class Surfaces {
    static let shared = Surfaces()

    private var watching: Set<AnyCancellable> = []
    /// What the widgets last drew, and when their picture was last written.
    private var drawn = ""
    private var written = 0.0

    /// Follow the store from the app's start to its end.
    func start(_ store: Store) {
        guard watching.isEmpty else { return }
        store.$server.combineLatest(store.$token)
            .removeDuplicates { $0 == $1 }
            .sink { server, token in
                let now = SBCredentials(server: server, token: token)
                guard SBShared.credentials != now else { return }
                SBShared.credentials = now
                WidgetCenter.shared.reloadAllTimelines()
            }
            .store(in: &watching)
        // `tasks` is set last in a refresh, so the state beside it is already the new one.
        store.$tasks.compactMap { $0 }
            .sink { [weak self, weak store] tasks in self?.refreshed(tasks, state: store?.state) }
            .store(in: &watching)
        #if os(iOS)
        LiveActivities.shared.adopt()
        #endif
    }

    private func refreshed(_ tasks: TasksResp, state: StateResp?) {
        let snap = SBSnapshot(tasks, state)
        let changed = snap.signature != drawn
        // Written when something changed, and now and then so a widget that can't reach the server has a recent one.
        if changed || snap.at - written > 300 {
            SBShared.snapshot = snap
            written = snap.at
        }
        if changed {
            drawn = snap.signature
            WidgetCenter.shared.reloadAllTimelines()
        }
        #if os(iOS)
        LiveActivities.shared.update(tasks)
        #endif
    }

    /// A task was started, run again or sent a message from this device: it gets a Live Activity while it runs.
    func started(_ task: Int) {
        #if os(iOS)
        LiveActivities.shared.started(task)
        #endif
    }

    /// A task's screen just read its log: it is open, and this is what it is doing.
    func viewed(_ detail: TaskDetail) {
        #if os(iOS)
        LiveActivities.shared.viewed(detail)
        #endif
    }
}

extension SBSnapshot {
    /// The same picture a widget reads from the daemon, from what the app already has.
    init(_ t: TasksResp, _ s: StateResp?) {
        self.init(
            at: Date().timeIntervalSince1970,
            running: t.tasks.filter(\.isLive).map {
                SBTask(id: $0.id, title: String($0.title.prefix(160)), status: $0.status, vendor: $0.vendor, host: $0.host,
                       repo: $0.repo, createdAt: $0.createdAt, updatedAt: $0.updatedAt)
            },
            approvals: t.approvals.map { SBApproval(id: $0.id, task: $0.task_id, vendor: $0.vendor, summary: $0.summary) },
            quota: ["claude", "codex", "agy"].map { id in
                let v = s?.vendors[id]
                return SBQuota(vendor: id, usedPct: v?.windows.compactMap(\.usedPct).max(), state: v?.state ?? "unknown")
            },
            names: (s?.extra ?? [:]).mapValues(\.name))
    }
}
