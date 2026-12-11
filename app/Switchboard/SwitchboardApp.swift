import SwiftUI

enum Pane: Hashable { case tasks, new, quota, settings }

@main
struct SwitchboardApp: App {
    @StateObject private var store = Store()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(store)
                .onOpenURL { store.pair($0) }
        }
        #if os(macOS)
        .defaultSize(width: 900, height: 680)
        #endif
    }
}

struct RootView: View {
    @EnvironmentObject var store: Store
    @Environment(\.scenePhase) private var phase
    @State private var section: Pane = .tasks

    var body: some View {
        TabView(selection: $section) {
            Tab("Tasks", systemImage: "checklist", value: Pane.tasks) {
                NavigationStack { TasksView() }
            }
            .badge(store.pendingApprovals)
            Tab("New task", systemImage: "plus.circle", value: Pane.new) {
                NavigationStack { NewTaskView(section: $section) }
            }
            Tab("Quota", systemImage: "gauge.with.needle", value: Pane.quota) {
                NavigationStack { QuotaView() }
            }
            Tab("Settings", systemImage: "gearshape", value: Pane.settings) {
                NavigationStack { SettingsView() }
            }
        }
        .tabViewStyle(.sidebarAdaptable)
        .onAppear { if !store.configured { section = .settings } }
        // Poll while the app is in front; the daemon is on the local tailnet, so this is cheap.
        .task(id: phase) {
            guard phase == .active else { return }
            while !Task.isCancelled {
                await store.refresh()
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }
}

/// A coloured capsule for a quota or task state.
struct Pill: View {
    let text: String
    let color: Color

    var body: some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(color.opacity(0.18), in: Capsule())
            .foregroundStyle(color)
    }
}

enum Tint {
    static func quota(_ state: String) -> Color {
        switch state {
        case "green": .green
        case "surplus": .teal
        case "amber": .orange
        case "red": .red
        default: .gray
        }
    }

    static func task(_ status: String) -> Color {
        switch status {
        case "merged", "deployed", "done_local": .green
        case "running", "testing", "reviewing", "merging", "deploying": .blue
        case "pr_open", "held", "no_changes": .orange
        case "failed", "deploy_failed": .red
        default: .gray
        }
    }

    static func vendor(_ id: String) -> Color {
        switch id {
        case "claude": .orange
        case "codex": .teal
        case "agy": .blue
        case "local": .brown
        default: .purple
        }
    }
}

/// Shown at the top of a screen when the last refresh failed.
struct ErrorBanner: View {
    @EnvironmentObject var store: Store

    var body: some View {
        if let e = store.error {
            Label(e, systemImage: "exclamationmark.triangle.fill")
                .font(.callout)
                .foregroundStyle(.red)
        }
    }
}
