import SwiftUI
#if os(macOS)
import AppKit
typealias PlatformColor = NSColor
#else
import UIKit
typealias PlatformColor = UIColor
#endif

// The look shared by the Mac app, the iPhone app, the web dashboard (web/index.html) and the public page:
// warm neutral surfaces, ink buttons, and colour used only for the vendors' "lines" and for status lamps.

extension PlatformColor {
    convenience init(hex: UInt32) {
        self.init(red: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255,
                  blue: CGFloat(hex & 0xff) / 255, alpha: 1)
    }
}

extension Color {
    init(light: UInt32, dark: UInt32) {
        #if os(macOS)
        self.init(nsColor: NSColor(name: nil) { a in
            a.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? NSColor(hex: dark) : NSColor(hex: light)
        })
        #else
        self.init(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) })
        #endif
    }
}

enum Theme {
    static let bg = Color(light: 0xF7F7F5, dark: 0x0F0F0E)
    static let sidebar = Color(light: 0xEEEEEA, dark: 0x0A0A09)
    static let surface = Color(light: 0xFFFFFF, dark: 0x181817)
    static let inset = Color(light: 0xF0F0ED, dark: 0x131312)
    static let rule = Color(light: 0xE1E1DC, dark: 0x2A2A28)
    static let text = Color(light: 0x1C1C1C, dark: 0xEDEDEB)
    static let muted = Color(light: 0x6F6F6C, dark: 0x9A9A96)
    static let faint = Color(light: 0xA6A6A1, dark: 0x5E5E5A)
    static let ok = Color(light: 0x2F9E63, dark: 0x4CC38A)
    static let warn = Color(light: 0xC0810B, dark: 0xE5B045)
    static let bad = Color(light: 0xD1483E, dark: 0xF0685E)

    /// Vertical padding of buttons and chips: taller on iPhone so they reach a 44pt touch target.
    #if os(iOS)
    static let tap: CGFloat = 11
    #else
    static let tap: CGFloat = 6
    #endif
}

enum Tint {
    static func vendor(_ id: String) -> Color {
        switch id {
        case "claude": Color(light: 0xD97757, dark: 0xE38D70)
        case "codex": Color(light: 0x0F9D7A, dark: 0x2CC7A0)
        case "agy": Color(light: 0x3B7BEA, dark: 0x6DA0FF)
        case "local": Color(light: 0x9A7B4F, dark: 0xC4A574)
        default: Color(light: 0x8A5CD6, dark: 0xA98BF0)
        }
    }

    static func quota(_ state: String) -> Color {
        switch state {
        case "green", "surplus": Theme.ok
        case "amber": Theme.warn
        case "red": Theme.bad
        default: Theme.faint
        }
    }

    static func quotaWord(_ state: String) -> String {
        switch state {
        case "green": "OK"
        case "surplus": "Spare"
        case "amber": "Tight"
        case "red": "Held back"
        default: "No reading"
        }
    }

    /// A task's lamp: the colour of whoever is running it while it's live, then the outcome.
    static func task(_ t: TaskItem) -> Color {
        switch t.status {
        case "merged", "deployed", "done_local", "answered": Theme.ok
        case "pr_open", "held", "no_changes": Theme.warn
        case "failed", "deploy_failed": Theme.bad
        case "queued", "cancelled": Theme.faint
        default: t.vendor.map(vendor) ?? Theme.faint
        }
    }
}

/// A status light. A live one sends out a slow ring.
struct Lamp: View {
    @Environment(\.accessibilityReduceMotion) private var still
    let color: Color
    var live = false
    var size: CGFloat = 8

    var body: some View {
        Circle().fill(color).frame(width: size, height: size)
            .background {
                if live, !still {
                    Circle().stroke(color, lineWidth: 1.5)
                        .phaseAnimator([false, true]) { ring, out in
                            ring.scaleEffect(out ? 2.6 : 1).opacity(out ? 0 : 0.7)
                        } animation: { _ in .easeOut(duration: 1.5) }
                }
            }
            .accessibilityHidden(true)
    }
}

/// The logo: the three vendors' lines running into one hub.
struct Mark: View {
    var size: CGFloat = 20

    var body: some View {
        Canvas { ctx, sz in
            let w = sz.width, h = sz.height
            let hub = CGPoint(x: w * 0.8, y: h * 0.5)
            for (i, id) in ["claude", "codex", "agy"].enumerated() {
                let y = h * (0.16 + 0.34 * CGFloat(i))
                var p = Path()
                p.move(to: CGPoint(x: w * 0.06, y: y))
                p.addCurve(to: hub, control1: CGPoint(x: w * 0.46, y: y), control2: CGPoint(x: w * 0.46, y: hub.y))
                ctx.stroke(p, with: .color(Tint.vendor(id)), style: StrokeStyle(lineWidth: max(1.5, w * 0.09), lineCap: .round))
            }
            let r = w * 0.15
            ctx.fill(Path(ellipseIn: CGRect(x: hub.x - r, y: hub.y - r, width: r * 2, height: r * 2)), with: .color(Theme.text))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// "● Codex gpt-x ── ● Antigravity": who runs a task and who checks it, drawn as a patched line.
struct PatchLine: View {
    @EnvironmentObject var store: Store
    let pick: Pick?
    var reviewer: Pick? = nil
    var waiting = "waits for a quota reset"

    var body: some View {
        HStack(spacing: 7) {
            if let p = pick {
                jack(p)
                if let r = reviewer {
                    Capsule()
                        .fill(LinearGradient(colors: [Tint.vendor(p.vendor), Tint.vendor(r.vendor)], startPoint: .leading, endPoint: .trailing))
                        .frame(width: 20, height: 2)
                    jack(r, note: "reviews")
                }
            } else {
                Lamp(color: Theme.faint)
                Text(waiting).font(.callout).foregroundStyle(Theme.muted)
            }
        }
        .lineLimit(1)
    }

    private func jack(_ p: Pick, note: String? = nil) -> some View {
        HStack(spacing: 5) {
            Lamp(color: Tint.vendor(p.vendor))
            Text(Names.vendor(p.vendor, store.state)).font(.callout.weight(.medium)).foregroundStyle(Theme.text)
            Text(note ?? p.model).font(.caption.monospaced()).foregroundStyle(Theme.muted)
        }
    }
}

/// A thin usage bar.
struct Meter: View {
    let value: Double
    let color: Color

    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.rule)
                Capsule().fill(color).frame(width: max(3, g.size.width * min(max(value, 0), 1)))
            }
        }
        .frame(height: 4)
    }
}

struct SectionLabel: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text.uppercased())
            .font(.caption2.weight(.semibold).monospaced())
            .tracking(0.9)
            .foregroundStyle(Theme.muted)
    }
}

/// The pill a menu sits behind in the composer.
struct Chip: View {
    let icon: String
    let text: String
    var tint: Color = Theme.text

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: icon).font(.caption)
            Text(text).lineLimit(1)
            Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold)).foregroundStyle(Theme.faint)
        }
        .font(.callout)
        .foregroundStyle(tint)
        .padding(.horizontal, 10)
        .padding(.vertical, Theme.tap)
        .background(Theme.inset, in: Capsule())
        .overlay(Capsule().stroke(Theme.rule))
        .contentShape(Capsule())
    }
}

/// A chip that opens a menu of choices: the composer's pickers, and the reply box's.
struct ChipMenu<Options: View>: View {
    let icon: String
    let text: String
    var tint: Color = Theme.text
    @Binding var selection: String
    let options: Options

    init(icon: String, text: String, tint: Color = Theme.text, selection: Binding<String>, @ViewBuilder options: () -> Options) {
        self.icon = icon
        self.text = text
        self.tint = tint
        _selection = selection
        self.options = options()
    }

    var body: some View {
        Menu {
            Picker(text, selection: $selection) { options }.pickerStyle(.inline).labelsHidden()
        } label: {
            Chip(icon: icon, text: text, tint: tint)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
    }
}

/// The round arrow that sends a composer's text.
struct SendFace: View {
    let ready: Bool
    let busy: Bool

    var body: some View {
        Group {
            if busy {
                ProgressView().controlSize(.small)
            } else {
                Image(systemName: "arrow.up").font(.system(size: 14, weight: .bold))
            }
        }
        .foregroundStyle(Theme.bg)
        .frame(width: 36, height: 36)
        .background(Theme.text.opacity(ready && !busy ? 1 : 0.25), in: Circle())
        .contentShape(Circle())
    }
}

/// Filled ink button: the one main action on a screen.
struct InkButton: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration) }

    private struct Face: View {
        @Environment(\.isEnabled) private var enabled
        let configuration: Configuration

        var body: some View {
            configuration.label
                .font(.callout.weight(.semibold))
                .foregroundStyle(Theme.bg)
                .padding(.horizontal, 14)
                .padding(.vertical, Theme.tap)
                .background(Theme.text.opacity(enabled ? (configuration.isPressed ? 0.75 : 1) : 0.25), in: Capsule())
                .contentShape(Capsule())
        }
    }
}

/// Outlined button for everything else.
struct QuietButton: ButtonStyle {
    var tint: Color = Theme.text

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.callout.weight(.medium))
            .foregroundStyle(tint)
            .padding(.horizontal, 14)
            .padding(.vertical, Theme.tap)
            .background(Theme.inset.opacity(configuration.isPressed ? 0.5 : 1), in: Capsule())
            .overlay(Capsule().stroke(Theme.rule))
            .contentShape(Capsule())
    }
}

extension View {
    func card(padding: CGFloat = 14) -> some View {
        self.padding(padding)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.rule))
    }
}
