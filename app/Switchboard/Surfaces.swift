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

/// Where a link, a widget or the menu bar item asks the window to go. RootView follows it.
@MainActor
final class Nav: ObservableObject {
    static let shared = Nav()
    @Published var want: Route?

    /// Follows switchboard://task/12, switchboard://new, switchboard://quota and switchboard://open. False for
    /// any other link (a pairing link is the store's to read).
    func open(_ url: URL) -> Bool {
        guard let target = SBLink.target(url) else { return false }
        switch target {
        case .task(let id): want = .task(id)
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
