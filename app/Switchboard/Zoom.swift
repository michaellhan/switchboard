import SwiftUI

// How big the Mac app's text is: ⌘+ and ⌘− step it, ⌘0 puts it back, and so do the same keys with Control. Every
// font of the app comes from `Font.ui`, which reads the size here, so a view that uses one is drawn again when it
// changes. An iPhone has its own text size setting, which the fonts follow there instead.

@Observable
final class Zoom {
    static let shared = Zoom()
    static let steps: [CGFloat] = [0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6]
    private static let key = "textSize"

    private(set) var scale: CGFloat = 1

    private init() {
        #if os(macOS)
        let kept = UserDefaults.standard.double(forKey: Self.key)
        if let step = Self.steps.first(where: { abs($0 - kept) < 0.01 }) { scale = step }
        #endif
    }

    var canGrow: Bool { scale < Self.steps.last! }
    var canShrink: Bool { scale > Self.steps.first! }

    func grow() { set(Self.steps.first { $0 > scale + 0.01 }) }
    func shrink() { set(Self.steps.last { $0 < scale - 0.01 }) }
    func reset() { set(1) }

    private func set(_ step: CGFloat?) {
        guard let step, step != scale else { return }
        scale = step
        UserDefaults.standard.set(Double(step), forKey: Self.key)
    }

    /// A width or height that has to keep up with the text in it.
    static func fit(_ points: CGFloat) -> CGFloat { (points * shared.scale).rounded() }
}

extension Font {
    /// The app's `.system(size:)`.
    static func ui(_ size: CGFloat, weight: Font.Weight = .regular, design: Font.Design = .default) -> Font {
        .system(size: size * Zoom.shared.scale, weight: weight, design: design)
    }

    /// The app's `.callout`, `.caption` and the rest. A Mac draws those at one size, so they are spelled out there.
    static func ui(_ style: Font.TextStyle) -> Font {
        #if os(macOS)
        let (size, weight): (CGFloat, Font.Weight) = switch style {
        case .largeTitle: (26, .regular)
        case .title: (22, .regular)
        case .title2: (17, .regular)
        case .title3: (15, .regular)
        case .headline: (13, .bold)
        case .callout: (12, .regular)
        case .subheadline: (11, .regular)
        case .footnote, .caption: (10, .regular)
        case .caption2: (10, .medium)
        default: (13, .regular)
        }
        return .system(size: size * Zoom.shared.scale, weight: weight)
        #else
        return .system(style)
        #endif
    }
}

#if os(macOS)
/// View > Zoom In, Zoom Out and Actual Size.
struct ZoomCommands: Commands {
    private let zoom = Zoom.shared

    var body: some Commands {
        CommandGroup(before: .toolbar) {
            Button("Zoom In") { zoom.grow() }.keyboardShortcut("+", modifiers: .command).disabled(!zoom.canGrow)
            Button("Zoom Out") { zoom.shrink() }.keyboardShortcut("-", modifiers: .command).disabled(!zoom.canShrink)
            Button("Actual Size") { zoom.reset() }.keyboardShortcut("0", modifiers: .command).disabled(zoom.scale == 1)
            Divider()
        }
    }
}

/// The same with Control, and + without Shift. Read as the keys are pressed: a menu item has room for one shortcut,
/// and a text box would take Control and a key for itself.
enum ZoomKeys {
    private static var watch: Any?

    static func start() {
        guard watch == nil else { return }
        watch = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { press($0) ? nil : $0 }
    }

    /// Whether the key was one of them.
    static func press(_ e: NSEvent) -> Bool {
        let held = e.modifierFlags.intersection([.command, .control, .option, .shift]), bare = held.subtracting(.shift)
        guard bare == .command || bare == .control, let key = e.charactersIgnoringModifiers else { return false }
        switch key {
        case "+", "=": Zoom.shared.grow()
        case "-", "_": Zoom.shared.shrink()
        case "0" where held == bare: Zoom.shared.reset()
        default: return false
        }
        return true
    }
}

enum TitleBar {
    /// What a double-click on a title bar does on this Mac: fill the screen (and back), unless System Settings says
    /// to minimise or to do nothing.
    static func doubleClick(_ window: NSWindow?) {
        guard let window, !window.styleMask.contains(.fullScreen) else { return }
        switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
        case "Minimize": window.performMiniaturize(nil)
        case "None": break
        default: window.performZoom(nil)
        }
    }
}
#endif

extension View {
    /// The window has no title bar of its own, so the app's headers stand in for it: double-click one to fill the
    /// screen, drag it to move the window. It goes behind what is on the header: around it, every button there would
    /// wait to see whether a second click comes. Words on the header are in front of it, so they get `titleBarWords`.
    @ViewBuilder func actsAsTitleBar() -> some View {
        #if os(macOS)
        background { Color.clear.titleBarWords() }
        #else
        self
        #endif
    }

    @ViewBuilder func titleBarWords() -> some View {
        #if os(macOS)
        contentShape(Rectangle())
            .gesture(TapGesture(count: 2).onEnded { TitleBar.doubleClick(NSApp.currentEvent?.window ?? NSApp.keyWindow) })
            .gesture(WindowDragGesture())
            .allowsWindowActivationEvents(true)
        #else
        self
        #endif
    }
}
