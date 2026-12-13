import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// The extensions' copy of the few colours and shapes they draw with. The app's own are in Switchboard/Theme.swift,
// which an extension can't compile (it knows the app's models): keep the two in step.

extension Color {
    init(light: UInt32, dark: UInt32) {
        func rgb(_ hex: UInt32) -> (CGFloat, CGFloat, CGFloat) {
            (CGFloat((hex >> 16) & 0xff) / 255, CGFloat((hex >> 8) & 0xff) / 255, CGFloat(hex & 0xff) / 255)
        }
        let l = rgb(light), d = rgb(dark)
        #if os(macOS)
        self.init(nsColor: NSColor(name: nil) { a in
            let c = a.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? d : l
            return NSColor(red: c.0, green: c.1, blue: c.2, alpha: 1)
        })
        #else
        self.init(uiColor: UIColor { t in
            let c = t.userInterfaceStyle == .dark ? d : l
            return UIColor(red: c.0, green: c.1, blue: c.2, alpha: 1)
        })
        #endif
    }
}

enum Palette {
    static let bg = Color(light: 0xF7F7F5, dark: 0x0F0F0E)
    static let surface = Color(light: 0xFFFFFF, dark: 0x181817)
    static let inset = Color(light: 0xF0F0ED, dark: 0x131312)
    static let rule = Color(light: 0xE1E1DC, dark: 0x2A2A28)
    static let text = Color(light: 0x1C1C1C, dark: 0xEDEDEB)
    static let muted = Color(light: 0x6F6F6C, dark: 0x9A9A96)
    static let faint = Color(light: 0xA6A6A1, dark: 0x5E5E5A)
    static let ok = Color(light: 0x2F9E63, dark: 0x4CC38A)
    static let warn = Color(light: 0xC0810B, dark: 0xE5B045)
    static let bad = Color(light: 0xD1483E, dark: 0xF0685E)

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
        case "green", "surplus": ok
        case "amber": warn
        case "red": bad
        default: faint
        }
    }

    /// A task's lamp: the colour of whoever is running it while it's live, then the outcome. `live` is what a
    /// working task with no vendor known gets.
    static func status(_ status: String, vendor: String? = nil, live: Color = text) -> Color {
        switch status {
        case "merged", "deployed", "done_local", "answered": ok
        case "pr_open", "held", "no_changes": warn
        case "failed", "deploy_failed": bad
        case "queued", "cancelled": faint
        default: vendor.flatMap { $0.isEmpty ? nil : Palette.vendor($0) } ?? live
        }
    }
}

/// A status light.
struct Dot: View {
    let color: Color
    var size: CGFloat = 8

    var body: some View {
        Circle().fill(color).frame(width: size, height: size).accessibilityHidden(true)
    }
}

/// A thin usage bar.
struct Bar: View {
    let value: Double
    let color: Color
    var height: CGFloat = 4

    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(Palette.rule)
                Capsule().fill(color).frame(width: max(3, g.size.width * min(max(value, 0), 1)))
            }
        }
        .frame(height: height)
    }
}

/// The logo: the three vendors' lines running into one hub. Drawn with shapes, which a widget keeps sharp.
struct Logo: View {
    var size: CGFloat = 16

    var body: some View {
        ZStack {
            ForEach(Array(["claude", "codex", "agy"].enumerated()), id: \.offset) { i, id in
                Line(row: i).stroke(Palette.vendor(id), style: StrokeStyle(lineWidth: max(1.5, size * 0.09), lineCap: .round))
            }
            Hub().fill(Palette.text)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private struct Line: Shape {
        let row: Int

        func path(in r: CGRect) -> Path {
            let hub = CGPoint(x: r.width * 0.8, y: r.height * 0.5)
            let y = r.height * (0.16 + 0.34 * CGFloat(row))
            var p = Path()
            p.move(to: CGPoint(x: r.width * 0.06, y: y))
            p.addCurve(to: hub, control1: CGPoint(x: r.width * 0.46, y: y), control2: CGPoint(x: r.width * 0.46, y: hub.y))
            return p
        }
    }

    private struct Hub: Shape {
        func path(in r: CGRect) -> Path {
            let c = CGPoint(x: r.width * 0.8, y: r.height * 0.5), radius = r.width * 0.15
            return Path(ellipseIn: CGRect(x: c.x - radius, y: c.y - radius, width: radius * 2, height: radius * 2))
        }
    }
}
