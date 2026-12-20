import SwiftUI
#if os(macOS)
import AppKit
#endif

extension View {
    /// Shift-Return starts a new line in a Mac text box, as Option-Return does, instead of sending what is typed.
    /// On an iPhone or iPad Return is already a new line.
    func newlineKeys() -> some View {
        #if os(macOS)
        background(NewlineKeys())
        #else
        self
        #endif
    }
}

#if os(macOS)
/// The key is read before the window sends it on: a text field's editor takes Return for itself (as Send) before
/// SwiftUI's own key handlers see it. This invisible view sits behind the text box and acts only when the field
/// being typed in lies inside it, so other text boxes in the window keep Shift-Return as it was.
private struct NewlineKeys: NSViewRepresentable {
    func makeNSView(context: Context) -> Marker { Marker() }
    func updateNSView(_ view: Marker, context: Context) {}
    static func dismantleNSView(_ view: Marker, coordinator: ()) { view.stop() }

    final class Marker: NSView {
        private var monitor: Any?

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            window == nil ? stop() : start()
        }

        func start() {
            guard monitor == nil else { return }
            monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                guard let self, self.take(event) else { return event }
                return nil
            }
        }

        func stop() {
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
        }

        /// Return or Enter with Shift (and no Command, Control or Option) in a field inside this box: a new line.
        private func take(_ event: NSEvent) -> Bool {
            let held = event.modifierFlags.intersection([.command, .control, .option, .shift])
            guard held == .shift, event.keyCode == 36 || event.keyCode == 76,
                  let window, event.window === window,
                  let editor = window.firstResponder as? NSTextView, editor.isEditable,
                  !editor.hasMarkedText(),  // mid-composition the input method takes the key (to commit what is typed)
                  let field = (editor.delegate as? NSView) ?? editor.superview
            else { return false }
            let box = convert(bounds, to: nil), spot = field.convert(field.bounds, to: nil)
            guard box.contains(NSPoint(x: spot.midX, y: spot.midY)) else { return false }
            editor.insertNewlineIgnoringFieldEditor(nil)
            return true
        }

        deinit { if let monitor { NSEvent.removeMonitor(monitor) } }
    }
}
#endif
