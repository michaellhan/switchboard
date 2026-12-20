import SwiftUI

/// What the main pane shows.
enum Route: Hashable {
    case compose, task(Int), quota, settings, automations
    /// Usage history and project memory (Insight.swift).
    case insight(InsightPage)

    static var start: Route {
        switch UserDefaults.standard.string(forKey: "startRoute") {
        case "quota": .quota
        case "settings": .settings
        case "automations": .automations
        case "usage": .insight(.usage)
        case "memory": .insight(.memory(nil))
        default: .compose
        }
    }
}

@main
enum Main {
    static func main() {
        #if os(macOS)
        AgentJob.runIfAsked() // doesn't return when launchd started the app to run an agent
        #endif
        SwitchboardApp.main()
    }
}

struct SwitchboardApp: App {
    @StateObject private var store = Store.shared
    // Receives this device's Apple push token (Push.swift).
    @PushDelegateAdaptor private var pushDelegate

    init() {
        Notifier.shared.start()
        Presence.shared.start()
        Surfaces.shared.start(Store.shared)
        #if os(macOS)
        MenuBar.poll()
        ZoomKeys.start()
        #endif
    }

    var body: some Scene {
        WindowGroup(id: "main") {
            RootView()
                .environmentObject(store)
                // A widget, a Live Activity or the menu bar item opens a task (switchboard://task/12); any other link pairs.
                .onOpenURL { if !Nav.shared.open($0) { store.pair($0) } }
                .task(id: [store.server, store.token]) { await PushCenter.shared.sync(server: store.server, token: store.token) }
                #if os(macOS)
                .frame(minWidth: 780, minHeight: 520)
                #endif
        }
        #if os(macOS)
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1040, height: 720)
        // Zooming the window fills the screen.
        .windowIdealSize(.maximum)
        .commands { ZoomCommands() }
        #endif
        #if os(macOS)
        MenuBarItem(store: store)
        #endif
    }
}

/// Top-level tabs on iPhone: Tasks, Automations, Quota, Settings.
private enum PhoneTab: Hashable {
    case tasks, automations, quota, settings
}

/// A task list on the left and one pane on the right on Mac/iPad; on iPhone a native bottom tab bar
/// (Tasks, Automations, Quota, Settings) where each tab has its own NavigationStack.
struct RootView: View {
    @EnvironmentObject var store: Store
    @Environment(\.scenePhase) private var phase
    @Environment(\.horizontalSizeClass) private var width
    // `-startRoute quota` (or settings) on the command line opens that pane first; used when checking the UI.
    @State private var route: Route = Route.start
    @State private var tab: PhoneTab = .tasks
    @State private var tasksPath: [Route] = []
    @State private var autoPath: [Route] = []
    @State private var quotaPath: [Route] = []
    @State private var settingsPath: [Route] = []
    @ObservedObject private var notifier = Notifier.shared

    private var compact: Bool { width == .compact }
    private var needsCount: Int {
        (store.tasks?.approvals.count ?? 0) + (store.tasks?.questions.count ?? 0)
    }

    var body: some View {
        Group {
            if compact {
                phoneShell
            } else {
                // Nothing is painted under the sidebar, so its glass shows the desktop through, as a Mac's do.
                HStack(spacing: 0) {
                    Sidebar(current: route, go: go).frame(width: Zoom.fit(272))
                    Divider().ignoresSafeArea()
                    pane(route).frame(maxWidth: .infinity, maxHeight: .infinity).background(Theme.bg)
                }
            }
        }
        .background { if compact { Theme.bg.ignoresSafeArea() } }
        #if os(macOS)
        // The strip above the headers, where the window's buttons are.
        .overlay(alignment: .top) { Color.clear.frame(height: 28).actsAsTitleBar().ignoresSafeArea() }
        .font(.ui(.body))
        #endif
        .tint(Theme.text)
        .environment(\.openRoute, OpenRoute(go: go))
        .onAppear { if !store.configured { go(.settings) } }
        // Poll while the app is running; the answers are small, so this is cheap. Behind other
        // apps it carries on at a slower pace: that is how a notification knows a task finished. An iPhone
        // stops when the app leaves the screen, as iOS would stop it anyway.
        .task(id: phase) {
            #if os(iOS)
            guard phase != .background else { return }
            #endif
            while !Task.isCancelled {
                await store.refresh()
                try? await Task.sleep(for: .seconds(phase == .active ? 5 : 10))
            }
        }
        // A tapped notification opens its task, at the question or approval it was about.
        .onReceive(notifier.$opened) { spot in
            guard let spot else { return }
            // Cleared once this value is in place: @Published says so just before it is.
            Task { @MainActor in if notifier.opened == spot { notifier.opened = nil } }
            Nav.shared.spot = spot
            // Already in that conversation: it stays, and moves to the spot.
            if compact ? (tab != .tasks || tasksPath != [.task(spot.task)]) : route != .task(spot.task) {
                go(.task(spot.task))
            }
        }
        // A link, a widget or the menu bar item asks for a pane.
        .onReceive(Nav.shared.$want) { want in
            guard let want else { return }
            Nav.shared.want = nil
            go(want)
        }
        #if os(macOS)
        // A link goes to the window that is open, not to a new one.
        .handlesExternalEvents(preferring: ["*"], allowing: ["*"])
        #endif
    }

    private var phoneShell: some View {
        TabView(selection: $tab) {
            NavigationStack(path: $tasksPath) {
                PhoneTasksHome(go: go, openQuota: { tab = .quota })
                    .navigationDestination(for: Route.self) { phonePane($0) }
            }
            .tabItem { Label("Tasks", systemImage: "square.stack.3d.up") }
            .badge(needsCount)
            .tag(PhoneTab.tasks)

            NavigationStack(path: $autoPath) {
                AutomationsView(go: go)
                    .navigationDestination(for: Route.self) { phonePane($0) }
            }
            .tabItem { Label("Automations", systemImage: "clock.arrow.2.circlepath") }
            .tag(PhoneTab.automations)

            NavigationStack(path: $quotaPath) {
                QuotaView()
                    .navigationDestination(for: Route.self) { phonePane($0) }
            }
            .tabItem { Label("Quota", systemImage: "gauge.with.needle") }
            .tag(PhoneTab.quota)

            NavigationStack(path: $settingsPath) {
                SettingsView()
                    .navigationDestination(for: Route.self) { phonePane($0) }
            }
            .tabItem { Label("Settings", systemImage: "gearshape") }
            .tag(PhoneTab.settings)
        }
    }

    private func go(_ r: Route) {
        if compact {
            switch r {
            case .compose, .task:
                tab = .tasks
                tasksPath = [r]
            case .automations:
                tab = .automations
                autoPath = []
            case .quota:
                tab = .quota
                quotaPath = []
            case .settings:
                tab = .settings
                settingsPath = []
            case .insight:
                switch tab {
                case .tasks: tasksPath.append(r)
                case .automations: autoPath.append(r)
                case .quota: quotaPath.append(r)
                case .settings: settingsPath.append(r)
                }
            }
        } else {
            route = r
        }
    }

    @ViewBuilder private func phonePane(_ r: Route) -> some View {
        switch r {
        case .compose, .task:
            pane(r).hidePhoneTabBar()
        default:
            pane(r)
        }
    }

    @ViewBuilder private func pane(_ r: Route) -> some View {
        switch r {
        case .compose: ComposeView(go: go)
        case .task(let id): TaskDetailView(id: id, go: go).id(id)
        case .quota: QuotaView()
        case .settings: SettingsView()
        case .automations: AutomationsView(go: go)
        case .insight(let page): InsightPane(page: page)
        }
    }
}
