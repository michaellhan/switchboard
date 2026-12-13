// Draws the app icon: three vendor-coloured lines merging through one switch point.
//   swift make-icon.swift <out-dir>   writes ios-1024.png (full bleed), mac-1024.png (rounded, with margin) and
//   maskable-1024.png (full bleed with the drawing pulled in, for the dashboard's web-app icon: Android crops it to a circle)
import AppKit
import CoreGraphics

let out = URL(fileURLWithPath: CommandLine.arguments.dropFirst().first ?? ".")
let size: CGFloat = 1024

func draw(mac: Bool, pad: CGFloat = 0) -> Data {
    let cs = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(data: nil, width: Int(size), height: Int(size), bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    // macOS icons carry their own rounded shape inside a margin; iOS masks a full-bleed square itself.
    let box = mac ? CGRect(x: 100, y: 100, width: 824, height: 824) : CGRect(x: 0, y: 0, width: size, height: size)
    if mac { ctx.addPath(CGPath(roundedRect: box, cornerWidth: 185, cornerHeight: 185, transform: nil)); ctx.clip() }
    let bg = CGGradient(colorsSpace: cs, colors: [CGColor(red: 0.07, green: 0.09, blue: 0.16, alpha: 1), CGColor(red: 0.12, green: 0.15, blue: 0.27, alpha: 1)] as CFArray, locations: [0, 1])!
    ctx.drawLinearGradient(bg, start: CGPoint(x: box.minX, y: box.minY), end: CGPoint(x: box.maxX, y: box.maxY), options: [])

    // The drawing sits in `art`: the whole box, or a smaller one in its middle.
    let art = box.insetBy(dx: box.width * pad, dy: box.height * pad)
    func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: art.minX + x * art.width, y: art.minY + y * art.height) }
    let hub = p(0.60, 0.50)
    let lines: [(CGFloat, CGColor)] = [
        (0.74, CGColor(red: 0.95, green: 0.62, blue: 0.36, alpha: 1)), // Claude
        (0.50, CGColor(red: 0.45, green: 0.85, blue: 0.75, alpha: 1)), // Codex
        (0.26, CGColor(red: 0.55, green: 0.68, blue: 1.00, alpha: 1)), // Antigravity
    ]
    ctx.setLineCap(.round)
    ctx.setLineWidth(art.width * 0.055)
    for (y, color) in lines {
        let start = p(0.20, y)
        ctx.setStrokeColor(color)
        ctx.move(to: start)
        ctx.addCurve(to: hub, control1: p(0.42, y), control2: p(0.42, 0.50))
        ctx.strokePath()
        ctx.setFillColor(color)
        let r = art.width * 0.048
        ctx.fillEllipse(in: CGRect(x: start.x - r, y: start.y - r, width: 2 * r, height: 2 * r))
    }
    let white = CGColor(red: 1, green: 1, blue: 1, alpha: 1)
    ctx.setStrokeColor(white)
    ctx.move(to: hub)
    ctx.addLine(to: p(0.80, 0.50))
    ctx.strokePath()
    ctx.setFillColor(white)
    let r = art.width * 0.075
    ctx.fillEllipse(in: CGRect(x: hub.x - r, y: hub.y - r, width: 2 * r, height: 2 * r))
    let end = p(0.80, 0.50), er = art.width * 0.048
    ctx.fillEllipse(in: CGRect(x: end.x - er, y: end.y - er, width: 2 * er, height: 2 * er))

    return NSBitmapImageRep(cgImage: ctx.makeImage()!).representation(using: .png, properties: [:])!
}

try draw(mac: false).write(to: out.appendingPathComponent("ios-1024.png"))
try draw(mac: true).write(to: out.appendingPathComponent("mac-1024.png"))
try draw(mac: false, pad: 0.1).write(to: out.appendingPathComponent("maskable-1024.png"))
