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
        #if os(iOS)
        Presence.shared.start()
        #endif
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

/// A task list on the left and one pane on the right, like other coding harnesses. On an iPhone the list is the
/// first screen and a pane is pushed over it.
struct RootView: View {
    @EnvironmentObject var store: Store
    @Environment(\.scenePhase) private var phase
    @Environment(\.horizontalSizeClass) private var width
    // `-startRoute quota` (or settings) on the command line opens that pane first; used when checking the UI.
    @State private var route: Route = Route.start
    @State private var path: [Route] = []
    @ObservedObject private var notifier = Notifier.shared

    private var compact: Bool { width == .compact }

    var body: some View {
        Group {
            if compact {
                NavigationStack(path: $path) {
                    Sidebar(current: nil, go: go)
                        .navigationDestination(for: Route.self) { pane($0) }
                        #if os(iOS)
                        .toolbar(.hidden, for: .navigationBar)
                        #endif
                }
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
            if compact ? path != [.task(spot.task)] : route != .task(spot.task) { go(.task(spot.task)) }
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

    private func go(_ r: Route) {
        if compact { path = [r] } else { route = r }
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
