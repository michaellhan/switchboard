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
    static let bg = Color(light: 0xF6F6F3, dark: 0x0D0D0C)
    static let sidebar = Color(light: 0xECECE7, dark: 0x090908)
    static let surface = Color(light: 0xFFFFFF, dark: 0x161615)
    static let surface2 = Color(light: 0xF1F1EC, dark: 0x1C1C1A)
    static let inset = Color(light: 0xF0F0EB, dark: 0x121211)
    static let rule = Color(light: 0xDFDFD8, dark: 0x272724)
    static let ruleSoft = Color(light: 0xEAEAE4, dark: 0x1F1F1D)
    static let text = Color(light: 0x181817, dark: 0xEFEFEC)
    static let muted = Color(light: 0x656560, dark: 0x989892)
    static let faint = Color(light: 0x9C9C96, dark: 0x62625D)
    static let ok = Color(light: 0x288F59, dark: 0x4CC38A)
    static let warn = Color(light: 0xB87A08, dark: 0xE5B045)
    static let bad = Color(light: 0xCB4339, dark: 0xF0685E)
    /// The fill behind the selected row of a list, as a Mac's sidebar greys it: see-through, so it sits on the
    /// sidebar's grey as well as on the page's.
    static let selection = Theme.text.opacity(0.09)
    static let hover = Theme.text.opacity(0.05)

    /// Vertical padding of buttons and chips: taller on iPhone so they reach a 44pt touch target.
    #if os(iOS)
    static let tap: CGFloat = 11
    #else
    static let tap: CGFloat = 6
    #endif

    /// The size a conversation is read and written at: the web dashboard's 15px on a Mac, where the system's
    /// body text is too small for a column this wide, and Dynamic Type's body on an iPhone.
    /// `heading` is a step up from it and `fine`, for tables, a step down. The same sizes for text drawn outside
    /// SwiftUI are in `Print` (RichText.swift).
    #if os(macOS)
    static var prose: Font { .ui(15) }
    static var heading: Font { .ui(16, weight: .semibold) }
    static var fine: Font { .ui(13.5) }
    #else
    static let prose = Font.body
    static let heading = Font.title3.weight(.semibold)
    static let fine = Font.callout
    #endif
}

/// The widest a conversation's column gets.
extension Theme {
    static var column: CGFloat { Zoom.fit(744) }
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
        case "pr_open", "not_merged", "held", "no_changes": Theme.warn
        case "failed", "deploy_failed": Theme.bad
        case "queued", "cancelled": Theme.muted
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
                Text(waiting).font(.ui(.callout)).foregroundStyle(Theme.muted)
            }
        }
        .lineLimit(1)
    }

    private func jack(_ p: Pick, note: String? = nil) -> some View {
        HStack(spacing: 5) {
            Lamp(color: Tint.vendor(p.vendor))
            Text(Names.vendor(p.vendor, store.state)).font(.ui(.callout).weight(.medium)).foregroundStyle(Theme.text)
            Text(note ?? p.model).font(.ui(.caption).monospaced()).foregroundStyle(Theme.muted)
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
                Capsule().fill(Theme.text.opacity(0.09))
                Capsule().fill(color)
                    .frame(width: max(4, g.size.width * min(max(value, 0), 1)))
                    .animation(.easeOut(duration: 0.24), value: value)
            }
        }
        .frame(height: 5)
    }
}

/// A group's heading, as a Mac's sidebars and settings write them: small, semibold and grey, in sentence case.
struct SectionLabel: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .font(.ui(11, weight: .semibold))
            .tracking(0.25)
            .foregroundStyle(Theme.muted)
    }
}

/// What the sidebar stands on: a flat neutral grey on every device. Not the Mac's see-through sidebar glass,
/// which lets the desktop picture through and tints the whole column (blue, with a blue wallpaper).
struct SidebarBackground: View {
    var body: some View {
        Theme.sidebar.ignoresSafeArea()
    }
}

/// What a menu sits behind in a composer: an icon, the choice and a small chevron, with nothing drawn around
/// them, so the pickers sit as quietly as other harnesses' model and mode chips.
/// Lays its children out in rows, starting a new row when the next one wouldn't fit: the composer's chips,
/// so none of them ends up out of reach.
struct Flow: Layout {
    var spacing: CGFloat = 2
    var lineSpacing: CGFloat = 4

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = rows(width: proposal.width ?? .infinity, subviews)
        let width = rows.map { $0.width }.max() ?? 0
        let height = rows.map { $0.height }.reduce(0, +) + lineSpacing * CGFloat(max(rows.count - 1, 0))
        return CGSize(width: proposal.width.map { min($0, width) } ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in rows(width: bounds.width, subviews) {
            var x = bounds.minX
            for i in row.items {
                let size = subviews[i].sizeThatFits(.unspecified)
                subviews[i].place(at: CGPoint(x: x, y: y + (row.height - size.height) / 2), proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += row.height + lineSpacing
        }
    }

    private struct Row { var items: [Int] = []; var width: CGFloat = 0; var height: CGFloat = 0 }

    private func rows(width: CGFloat, _ subviews: Subviews) -> [Row] {
        var rows: [Row] = [Row()]
        for i in subviews.indices {
            let size = subviews[i].sizeThatFits(.unspecified)
            let add = rows[rows.count - 1].items.isEmpty ? size.width : size.width + spacing
            if !rows[rows.count - 1].items.isEmpty && rows[rows.count - 1].width + add > width {
                rows.append(Row())
            }
            let last = rows.count - 1
            rows[last].width += rows[last].items.isEmpty ? size.width : size.width + spacing
            rows[last].height = max(rows[last].height, size.height)
            rows[last].items.append(i)
        }
        return rows.filter { !$0.items.isEmpty }
    }
}

struct Chip: View {
    let icon: String
    let text: String
    var tint: Color = Theme.text

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: icon).font(.ui(.caption))
            Text(text).lineLimit(1)
            Image(systemName: "chevron.down").font(.ui(8, weight: .bold)).foregroundStyle(Theme.faint)
        }
        .font(.ui(.callout))
        .foregroundStyle(tint)
        .padding(.horizontal, 8)
        .padding(.vertical, Theme.tap)
        .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
}

/// The composers' Options button: shows or tucks away the choices still on their defaults. A choice you changed stays out either way.
struct OptionsToggle: View {
    @Binding var on: Bool
    @State private var over = false

    var body: some View {
        Button { withAnimation(.easeOut(duration: 0.15)) { on.toggle() } } label: {
            Image(systemName: "slider.horizontal.3")
                .font(.ui(.callout))
                .foregroundStyle(on ? Theme.text : Theme.muted)
                .padding(.horizontal, 9)
                .padding(.vertical, Theme.tap)
                .background(Theme.text.opacity(on ? 0.09 : over ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
        .onPointer { over = $0 }
        .help(on ? "Fewer options" : "More options: project, agent, effort, permissions, tools, race, split")
        .accessibilityLabel(on ? "Fewer options" : "More options")
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// A chip that opens a menu of choices: the composer's pickers, and the reply box's.
struct ChipMenu<Options: View>: View {
    @Environment(\.chipRows) private var rows
    let title: String
    let icon: String
    let text: String
    var tint: Color = Theme.text
    @Binding var selection: String
    let options: Options
    // The fill sits behind the menu, not in its label: a menu's label doesn't hear the pointer.
    @State private var over = false

    /// `title` names the choice where it is a row of the options sheet; a chip shows only what is picked.
    init(_ title: String = "", icon: String, text: String, tint: Color = Theme.text, selection: Binding<String>, @ViewBuilder options: () -> Options) {
        self.title = title
        self.icon = icon
        self.text = text
        self.tint = tint
        _selection = selection
        self.options = options()
    }

    var body: some View {
        if rows { row } else { chip }
    }

    private var row: some View {
        NavigationLink {
            ChoiceList(title: title.isEmpty ? text : title, selection: $selection) { options }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: icon).foregroundStyle(tint == Theme.text ? Theme.muted : tint).frame(width: 24)
                Text(title.isEmpty ? text : title).foregroundStyle(Theme.text).layoutPriority(1)
                Spacer(minLength: 12)
                if !title.isEmpty { Text(text).foregroundStyle(tint == Theme.text ? Theme.muted : tint).lineLimit(1).truncationMode(.middle) }
            }
            .frame(minHeight: 32)
        }
    }

    private var chip: some View {
        Menu {
            Picker(text, selection: $selection) { options }.pickerStyle(.inline).labelsHidden()
        } label: {
            Chip(icon: icon, text: text, tint: tint)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .background(Theme.text.opacity(over ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .onPointer { over = $0 }
    }
}

/// The round button that sends a composer's text. With `stop` it shows a square instead: it ends what is running.
struct SendFace: View {
    let ready: Bool
    let busy: Bool
    var stop = false

    #if os(macOS)
    static let size: CGFloat = 32
    #else
    static let size: CGFloat = 36
    #endif

    var body: some View {
        Group {
            if busy {
                ProgressView().controlSize(.small)
            } else if stop {
                RoundedRectangle(cornerRadius: 2.5, style: .continuous).frame(width: 11, height: 11)
            } else {
                Image(systemName: "arrow.up").font(.ui(13, weight: .bold))
            }
        }
        .foregroundStyle(Theme.bg)
        .frame(width: Self.size, height: Self.size)
        .background(Theme.text.opacity(ready && !busy ? 1 : 0.25), in: Circle())
        #if os(iOS)
        .frame(width: 44, height: 44)
        #endif
        .contentShape(Rectangle())
    }
}

/// Text with a highlight passing through it: something is being worked on. It holds still under Reduce Motion.
struct Shimmer: View {
    @Environment(\.accessibilityReduceMotion) private var still
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .foregroundStyle(Theme.muted)
            .overlay {
                if !still {
                    TimelineView(.animation(minimumInterval: 1 / 30)) { time in
                        GeometryReader { g in
                            // The band is 0.72 of the text wide and crosses it, from off one side to off the other, every 1.8 s.
                            let across = time.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.8) / 1.8
                            LinearGradient(colors: [Theme.text.opacity(0), Theme.text, Theme.text.opacity(0)], startPoint: .leading, endPoint: .trailing)
                                .frame(width: g.size.width * 0.72)
                                .offset(x: g.size.width * (2 * across - 0.86))
                        }
                    }
                    .mask { Text(text) }
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                }
            }
    }
}

/// Filled ink button: the one main action on a screen.
struct InkButton: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration) }

    private struct Face: View {
        @Environment(\.isEnabled) private var enabled
        @State private var over = false
        let configuration: Configuration

        var body: some View {
            configuration.label
                .font(.ui(.callout).weight(.semibold))
                .foregroundStyle(Theme.bg)
                .padding(.horizontal, 14)
                .padding(.vertical, Theme.tap)
                .background(Theme.text.opacity(enabled ? (configuration.isPressed ? 0.78 : over ? 0.88 : 1) : 0.25), in: Capsule())
                .scaleEffect(configuration.isPressed ? 0.98 : 1)
                .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
                .contentShape(Capsule())
                .onPointer { over = $0 }
        }
    }
}

/// Outlined button for everything else.
struct QuietButton: ButtonStyle {
    var tint: Color = Theme.text

    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration, tint: tint) }

    private struct Face: View {
        @State private var over = false
        let configuration: Configuration
        let tint: Color

        var body: some View {
            configuration.label
                .font(.ui(.callout).weight(.medium))
                .foregroundStyle(tint)
                .padding(.horizontal, 14)
                .padding(.vertical, Theme.tap)
                .background((over ? Theme.surface2 : Theme.inset).opacity(configuration.isPressed ? 0.6 : 1), in: Capsule())
                .overlay(Capsule().stroke(over ? Theme.faint : Theme.rule))
                .scaleEffect(configuration.isPressed ? 0.98 : 1)
                .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
                .contentShape(Capsule())
                .onPointer { over = $0 }
        }
    }
}

/// An action that stays out of the way, in a header or a row: an icon and a word, with no fill until the
/// pointer is on it.
struct GhostButton: ButtonStyle {
    /// Stays filled: a toggle that is switched on.
    var on = false
    var height: CGFloat = 30

    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration, on: on, height: height) }

    private struct Face: View {
        let configuration: Configuration
        let on: Bool
        let height: CGFloat
        @State private var over = false

        var body: some View {
            let lit = on || over || configuration.isPressed
            configuration.label
                .font(.ui(13, weight: .medium))
                .foregroundStyle(lit ? Theme.text : Theme.muted)
                .padding(.horizontal, 9)
                .frame(minWidth: height, minHeight: height)
                .background(Theme.text.opacity(lit ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                #if os(iOS)
                .frame(minWidth: 44, minHeight: 44)
                #endif
                .contentShape(Rectangle())
                .onPointer { over = $0 }
        }
    }
}

extension View {
    func card(padding: CGFloat = 15) -> some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return self.padding(padding)
            .background {
                shape.fill(Theme.surface)
                    .shadow(color: .black.opacity(0.045), radius: 8, y: 2)
            }
            .overlay(shape.strokeBorder(Theme.rule, lineWidth: 1))
    }

    /// The box a composer's text and chips sit in: a hairline that darkens while it has the keyboard, and a soft
    /// shadow that lifts it off the page.
    func composerBox(focused: Bool, hearing: Bool = false) -> some View {
        let outline = RoundedRectangle(cornerRadius: hearing ? 26 : 18, style: .continuous)
        return self.background {
            outline.fill(Theme.surface)
                .shadow(color: .black.opacity(focused ? 0.08 : 0.05), radius: focused ? 22 : 16, y: 6)
        }
        .overlay(outline.strokeBorder(focused ? Theme.text.opacity(0.20) : Theme.rule, lineWidth: 1))
        .animation(.easeOut(duration: 0.16), value: focused)
    }

    /// A small text button's touch area: grown to about 44pt on an iPhone, without moving what is around it.
    func roomToTap() -> some View {
        #if os(iOS)
        contentShape(Rectangle().inset(by: -14))
        #else
        contentShape(Rectangle())
        #endif
    }

    /// Follow the pointer over a view. Only a Mac has one to follow.
    func onPointer(_ change: @escaping (Bool) -> Void) -> some View {
        #if os(macOS)
        onHover(perform: change)
        #else
        self
        #endif
    }

    /// Hide the iOS tab bar on pushed full-screen detail/compose views.
    @ViewBuilder func hidePhoneTabBar() -> some View {
        #if os(iOS)
        self.toolbar(.hidden, for: .tabBar)
        #else
        self
        #endif
    }
}

/// A compact tinted status or vendor badge: subtle translucent fill, crisp hairline, and high-contrast text.
struct StatusPill: View {
    let text: String
    let color: Color
    var live = false
    var dot = true

    var body: some View {
        HStack(spacing: 5) {
            if dot { Lamp(color: color, live: live, size: 6) }
            Text(text)
                .font(.ui(11, weight: .semibold))
                .foregroundStyle(color)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3.5)
        .background(color.opacity(0.11), in: Capsule())
        .overlay(Capsule().strokeBorder(color.opacity(0.22), lineWidth: 0.75))
    }
}

/// A subtle rounded-square icon tile for card headers, devices, and navigation rows.
struct IconBadge: View {
    let systemName: String
    var color: Color = Theme.text
    var size: CGFloat = 30

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
        Image(systemName: systemName)
            .font(.ui(size * 0.44, weight: .semibold))
            .foregroundStyle(color)
            .frame(width: size, height: size)
            .background(color.opacity(0.10), in: shape)
            .overlay(shape.strokeBorder(color.opacity(0.16), lineWidth: 0.75))
    }
}

/// Floating primary "New task" action pill for the iPhone Tasks home screen.
struct FloatingComposeButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                Image(systemName: "plus")
                    .font(.ui(14, weight: .bold))
                Text("New task")
                    .font(.ui(15, weight: .semibold))
            }
            .foregroundStyle(Theme.bg)
            .padding(.horizontal, 18)
            .padding(.vertical, 13)
            .background(Theme.text, in: Capsule())
            .shadow(color: .black.opacity(0.22), radius: 14, y: 6)
            .shadow(color: .black.opacity(0.08), radius: 3, y: 1)
        }
        .buttonStyle(FABPressStyle())
        .accessibilityLabel("New task")
    }
}

private struct FABPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.95 : 1)
            .animation(.spring(response: 0.22, dampingFraction: 0.75), value: configuration.isPressed)
    }
}

/// Compact header pill showing the three vendors' live status dots at a glance on iPhone.
struct QuotaDotsPill: View {
    @EnvironmentObject var store: Store
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                ForEach(["claude", "codex", "agy"], id: \.self) { id in
                    let state = store.state?.vendors[id]?.state ?? "unknown"
                    Circle()
                        .fill(state == "unknown" ? Theme.faint : Tint.vendor(id))
                        .opacity(state == "red" ? 0.35 : 1)
                        .frame(width: 7, height: 7)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .background(Theme.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(Theme.rule, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("View quota and routing")
    }
}
