import SwiftUI

/// What the main pane shows.
enum Route: Hashable {
    case compose, task(Int), quota, settings
    /// Usage history and project memory (Insight.swift).
    case insight(InsightPage)

    static var start: Route {
        switch UserDefaults.standard.string(forKey: "startRoute") {
        case "quota": .quota
        case "settings": .settings
        case "usage": .insight(.usage)
        case "memory": .insight(.memory(nil))
        default: .compose
        }
    }
}

@main
struct SwitchboardApp: App {
    @StateObject private var store = Store()

    init() {
        Notifier.shared.start()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(store)
                .onOpenURL { store.pair($0) }
                #if os(macOS)
                .frame(minWidth: 780, minHeight: 520)
                #endif
        }
        #if os(macOS)
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1040, height: 720)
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
                HStack(spacing: 0) {
                    Sidebar(current: route, go: go).frame(width: 288)
                    Rectangle().fill(Theme.rule).frame(width: 1).ignoresSafeArea()
                    pane(route).frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .background(Theme.bg)
        .tint(Theme.text)
        .environment(\.openRoute, OpenRoute(go: go))
        .onAppear { if !store.configured { go(.settings) } }
        // Poll while the app is running; the daemon is on the local tailnet, so this is cheap. Behind other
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
        // A tapped notification opens its task.
        .onReceive(notifier.$opened) { id in
            guard let id else { return }
            notifier.opened = nil
            go(.task(id))
        }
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
        case .insight(let page): InsightPane(page: page)
        }
    }
}
