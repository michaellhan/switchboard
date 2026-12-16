#if os(macOS)
import AppKit
import SwiftUI

// The Mac's menu bar item: what is running and what needs you, without the window. The app stays alive in the
// menu bar when its window is closed (a SwiftUI Mac app doesn't quit with its last window), and this keeps the
// polling going while it is.

enum MenuBar {
    /// The Settings switch, on unless it was turned off.
    static let key = "menuBar"
    static var shown: Bool { UserDefaults.standard.object(forKey: key) as? Bool ?? true }

    /// The app's own window, if one is open (or in the Dock): not a panel, a sheet, or the menu bar item's own window.
    @MainActor static var window: NSWindow? {
        NSApp.windows.first { ordinary($0) && ($0.isVisible || $0.isMiniaturized) }
    }

    /// A window of the app's own kind, as opposed to the panel this item opens.
    @MainActor static func ordinary(_ w: NSWindow) -> Bool {
        !(w is NSPanel) && !w.className.contains("MenuBarExtra") && w.level == .normal && w.canBecomeMain
    }

    /// Bring the window forward, or open one when it was closed, and show `route` in it.
    @MainActor static func open(_ route: Route? = nil, with openWindow: OpenWindowAction) {
        if let route { Nav.shared.want = route }
        NSApp.activate(ignoringOtherApps: true)
        if let w = window {
            if w.isMiniaturized { w.deminiaturize(nil) }
            w.makeKeyAndOrderFront(nil)
        } else {
            openWindow(id: "main")
        }
    }

    /// With the window closed nothing else asks the daemon, so this does: every 10 seconds, only while the
    /// menu bar item is shown and no window is doing it already.
    @MainActor static func poll() {
        guard poller == nil else { return }
        poller = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(10))
                if shown, window == nil { await Store.shared.refresh() }
            }
        }
    }
    @MainActor private static var poller: Task<Void, Never>?

    /// The logo as a menu bar picture, in the menu bar's own ink. A small dot low on the right says something is
    /// running; a larger mark at the top right, like a badge, says something needs you.
    static func icon(running: Bool, needs: Bool) -> NSImage { needs ? asking : running ? busy : idle }
    private static let idle = draw(running: false, needs: false)
    private static let busy = draw(running: true, needs: false)
    private static let asking = draw(running: false, needs: true)

    private static func draw(running: Bool, needs: Bool) -> NSImage {
        let image = NSImage(size: NSSize(width: 22, height: 18), flipped: true) { _ in
            let w: CGFloat = 16, h: CGFloat = 16, x: CGFloat = 1, y: CGFloat = 1
            let hub = CGPoint(x: x + w * 0.8, y: y + h * 0.5)
            NSColor.black.set()
            for i in 0..<3 {
                let ly = y + h * (0.16 + 0.34 * CGFloat(i))
                let line = NSBezierPath()
                line.move(to: CGPoint(x: x + w * 0.06, y: ly))
                line.curve(to: hub, controlPoint1: CGPoint(x: x + w * 0.46, y: ly), controlPoint2: CGPoint(x: x + w * 0.46, y: hub.y))
                line.lineWidth = 1.5
                line.lineCapStyle = .round
                line.stroke()
            }
            func disc(_ c: CGPoint, _ r: CGFloat) { NSBezierPath(ovalIn: CGRect(x: c.x - r, y: c.y - r, width: r * 2, height: r * 2)).fill() }
            disc(hub, w * 0.15)
            // A mark sits in a ring of clear space, so it reads apart from the lines under it.
            func mark(_ c: CGPoint, _ r: CGFloat) {
                NSGraphicsContext.current?.compositingOperation = .clear
                disc(c, r + 1.3)
                NSGraphicsContext.current?.compositingOperation = .sourceOver
                disc(c, r)
            }
            if needs {
                mark(CGPoint(x: 18, y: 3.6), 3.1)
            } else if running {
                mark(CGPoint(x: 19, y: 15), 1.8)
            }
            return true
        }
        image.isTemplate = true
        return image
    }
}

/// The scene that puts the item in the menu bar.
struct MenuBarItem: Scene {
    let store: Store
    @AppStorage(MenuBar.key) private var shown = true

    var body: some Scene {
        MenuBarExtra(isInserted: $shown) {
            MenuBarPanel().environmentObject(store)
        } label: {
            MenuBarLabel(store: store)
        }
        .menuBarExtraStyle(.window)
    }
}

/// The picture in the menu bar. It watches the store itself, so it changes as tasks start, finish and ask.
private struct MenuBarLabel: View {
    @ObservedObject var store: Store

    var body: some View {
        let running = store.tasks?.tasks.contains(where: \.isLive) ?? false
        let needs = store.pendingApprovals > 0
        Image(nsImage: MenuBar.icon(running: running, needs: needs))
            .accessibilityLabel(needs ? "Switchboard: a task needs you" : running ? "Switchboard: tasks are running" : "Switchboard")
    }
}

/// What the menu bar item opens.
struct MenuBarPanel: View {
    @EnvironmentObject var store: Store
    @Environment(\.openWindow) private var openWindow
    @Environment(\.dismiss) private var dismiss

    private var running: [TaskItem] { (store.tasks?.tasks ?? []).filter(\.isLive) }
    private var asks: [Approval] { store.tasks?.approvals ?? [] }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Mark(size: 16)
                Text("Switchboard").font(.ui(.callout).weight(.semibold))
                Spacer()
                Text(summary).font(.ui(.caption)).foregroundStyle(Theme.muted)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            rule

            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if !store.configured {
                        note("Switchboard isn't set up yet. Open it and add the server in Settings.")
                    } else if let e = store.error, store.tasks == nil {
                        note(e)
                    }
                    if !asks.isEmpty {
                        label("Needs you")
                        ForEach(asks) { a in
                            MenuAsk(approval: a) { go(.task(a.task_id)) }.padding(.horizontal, 10).padding(.bottom, 6)
                        }
                    }
                    label("Running")
                    if running.isEmpty {
                        Text("Nothing is running.").font(.ui(.callout)).foregroundStyle(Theme.muted)
                            .padding(.horizontal, 14).padding(.bottom, 6)
                    }
                    ForEach(running.prefix(8)) { t in
                        MenuRow { go(.task(t.id)) } label: {
                            Lamp(color: Tint.task(t), live: t.status != "queued")
                            Text(t.title).font(.ui(.callout)).foregroundStyle(Theme.text).lineLimit(1)
                            Spacer(minLength: 8)
                            Text(who(t)).font(.ui(.caption)).foregroundStyle(Theme.muted).lineLimit(1).layoutPriority(1)
                        }
                    }
                    if running.count > 8 {
                        Text("and \(running.count - 8) more").font(.ui(.caption)).foregroundStyle(Theme.muted)
                            .padding(.horizontal, 14).padding(.vertical, 4)
                    }
                }
                .padding(.bottom, 6)
            }
            .frame(maxHeight: 380)
            .fixedSize(horizontal: false, vertical: true)

            // The quota stays in view however long the lists above it get.
            rule
            label("Quota")
            MenuRow { go(.quota) } label: {
                VStack(spacing: 8) {
                    ForEach(["claude", "codex", "agy"], id: \.self) { MenuQuota(id: $0, verdict: store.state?.vendors[$0]) }
                }
            }
            .accessibilityLabel("Quota and routing")
            .padding(.bottom, 6)

            rule
            VStack(spacing: 0) {
                MenuRow { go(.compose) } label: {
                    Image(systemName: "square.and.pencil").frame(width: 16)
                    Text("New task…")
                    Spacer()
                }
                MenuRow { go(nil) } label: {
                    Image(systemName: "macwindow").frame(width: 16)
                    Text("Open Switchboard")
                    Spacer()
                }
                MenuRow { NSApp.terminate(nil) } label: {
                    Image(systemName: "power").frame(width: 16)
                    Text("Quit Switchboard")
                    Spacer()
                }
            }
            .font(.ui(.callout))
            .padding(.vertical, 5)
        }
        .frame(width: 330)
        .background(Theme.bg)
        .tint(Theme.text)
        // Opened with the window closed, the list may be minutes old.
        .task { await store.refresh() }
    }

    private var rule: some View { Rectangle().fill(Theme.rule).frame(height: 1) }

    private var summary: String {
        var bits: [String] = []
        if !running.isEmpty { bits.append("\(running.count) running") }
        if !asks.isEmpty { bits.append("\(asks.count) need\(asks.count == 1 ? "s" : "") you") }
        return bits.isEmpty ? (store.tasks == nil ? "" : "Idle") : bits.joined(separator: " · ")
    }

    private func label(_ text: String) -> some View {
        SectionLabel(text).padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 5)
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.ui(.callout)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 14).padding(.top, 10)
    }

    /// "Codex · Testing", or "Queued" before anyone has it.
    private func who(_ t: TaskItem) -> String {
        let status = Names.status[t.status] ?? t.status
        guard let v = t.vendor, !v.isEmpty else { return status }
        return "\(Names.vendor(v, store.state)) · \(status)"
    }

    /// Show the window at `route` (or as it is) and put the panel away.
    private func go(_ route: Route?) {
        // The panel is the key window while it is being clicked.
        let panel = NSApp.keyWindow
        MenuBar.open(route, with: openWindow)
        dismiss()
        if let panel, !MenuBar.ordinary(panel), panel.isVisible { panel.close() }
    }
}

/// A line of the panel that can be clicked, lit while the pointer is on it like a menu's.
private struct MenuRow<Label: View>: View {
    let action: () -> Void
    @ViewBuilder let label: Label
    @State private var over = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) { label }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.text.opacity(over ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 6)
        .onHover { over = $0 }
    }
}

/// A subscription's line, as at the foot of the sidebar.
private struct MenuQuota: View {
    let id: String
    let verdict: VendorVerdict?

    var body: some View {
        let used = verdict?.windows.compactMap(\.usedPct).max()
        HStack(spacing: 8) {
            Lamp(color: Tint.vendor(id))
            Text(Names.vendors[id] ?? id).font(.ui(.caption).weight(.medium)).foregroundStyle(Theme.text)
                .frame(width: 76, alignment: .leading)
            Meter(value: (used ?? 0) / 100, color: Tint.quota(verdict?.state ?? "unknown"))
            Text(used.map { "\(Int($0.rounded()))%" } ?? "–")
                .font(.ui(.caption2).monospaced())
                .foregroundStyle(Theme.muted)
                .frame(width: 34, alignment: .trailing)
        }
    }
}

/// A step an agent can't take without you. A short one is answered here; a long one is read in the window first.
private struct MenuAsk: View {
    @EnvironmentObject var store: Store
    let approval: Approval
    let open: () -> Void
    @State private var deciding = false

    /// Short enough to judge from two lines.
    private var simple: Bool {
        let d = approval.detail ?? ""
        return d.count <= 160 && !d.contains("\n")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 7) {
                Lamp(color: Theme.warn, live: true)
                Text("\(Names.vendor(approval.vendor, store.state)) asks · #\(approval.task_id)")
                    .font(.ui(.caption).weight(.medium))
                    .foregroundStyle(Theme.muted)
            }
            Text(approval.summary).font(.ui(.callout).weight(.medium)).lineLimit(3).fixedSize(horizontal: false, vertical: true)
            if let d = approval.detail, !d.isEmpty {
                Text(d).font(.ui(.caption).monospaced()).foregroundStyle(Theme.muted).lineLimit(2)
            }
            HStack(spacing: 8) {
                if simple {
                    Button("Allow") { decide(true) }.buttonStyle(InkButton())
                    Button("Deny") { decide(false) }.buttonStyle(QuietButton(tint: Theme.bad))
                    Spacer(minLength: 0)
                    Button("Open", action: open).buttonStyle(GhostButton())
                } else {
                    Button("Review…", action: open).buttonStyle(InkButton())
                }
            }
            .disabled(deciding)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(padding: 11)
    }

    private func decide(_ allow: Bool) {
        deciding = true
        Task {
            await store.decide(approval.id, allow: allow)
            deciding = false
        }
    }
}

/// The Settings card with the switch.
struct MenuBarSetting: View {
    @AppStorage(MenuBar.key) private var shown = true

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionLabel("Menu bar")
            Toggle(isOn: $shown) {
                Text("Show in menu bar").font(.ui(.callout))
            }
            .tint(Theme.text)
            .toggleStyle(.switch)
            .controlSize(.small)
            Text("What is running and what needs you, a click away. Switchboard keeps checking with its window closed; quit it from the menu bar item, or with ⌘Q while it is in front.")
                .font(.ui(.caption))
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }
}
#endif
