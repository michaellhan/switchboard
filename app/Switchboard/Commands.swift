import SwiftUI

// Commands typed in a message box: "/btw why that library?" asks it in the side chat, "/plan" turns plan mode on.
// The list that opens on "/" (Suggester in Assist.swift) offers them ahead of the saved prompts. Anything that isn't
// one of these goes to the agent as it was typed. The dashboard's copy is web/commands.js: keep the two alike.

/// Something to do by typing its name after a "/".
struct Command {
    /// One of the things a command picks from: a project, a model.
    struct Choice: Equatable {
        let value: String
        let label: String
        var note = ""
    }

    let name: String
    /// Other names for it.
    var also: [String] = []
    /// Its line in the list.
    let says: String
    let icon: String
    /// What may follow it, in a word; nothing may when this is nil.
    var takes: String?
    /// What follows can't be left out.
    var must = false
    /// It picks from a list.
    var choices: (() -> [Choice])?
    let run: (String) -> Void

    func named(_ typed: String) -> Bool { name == typed || also.contains(typed) }
}

/// Reading what was typed after a "/".
enum Slash {
    enum Outcome: Equatable {
        /// An ordinary message.
        case no
        case ran
        /// It is a command, but it couldn't be done: why, in a line.
        case stuck(String)
    }

    /// The word after the "/" and everything behind it; nil for text that doesn't start with "/word". `rest` is nil
    /// while only the word has been typed.
    static func split(_ text: String) -> (name: String, rest: String?)? {
        guard text.hasPrefix("/") else { return nil }
        let word = text.dropFirst().prefix { $0.isASCII && $0.isLetter }
        let behind = text[word.endIndex...]
        guard !word.isEmpty, behind.isEmpty || behind.first!.isWhitespace else { return nil }
        return (word.lowercased(), behind.isEmpty ? nil : String(behind.dropFirst()))
    }

    /// The command a message is, and what follows its name; nil for an ordinary message.
    static func parse(_ text: String, _ commands: [Command]) -> (command: Command, rest: String)? {
        guard let (name, behind) = split(trim(text)), let command = commands.first(where: { $0.named(name) }) else { return nil }
        let rest = trim(behind ?? "")
        // "/stop doing that" is something to tell the agent: a command that takes nothing stands alone.
        return rest.isEmpty || command.takes != nil ? (command, rest) : nil
    }

    /// The commands to offer for what is typed after the "/", the best match first.
    static func find(_ typed: String, _ commands: [Command]) -> [Command] {
        func rank(_ c: Command) -> Int {
            c.name.hasPrefix(typed) ? 0 : c.also.contains { $0.hasPrefix(typed) } ? 1 : c.name.contains(typed) ? 2 : 3
        }
        return (0..<3).flatMap { r in commands.filter { rank($0) == r } }
    }

    /// The choices that match what is typed: every word of it, with an exact match first.
    static func match(_ typed: String, _ choices: [Command.Choice]) -> [Command.Choice] {
        let q = trim(typed).lowercased(), words = q.split(whereSeparator: \.isWhitespace)
        let found = choices.filter { c in
            let hay = "\(c.label) \(c.value) \(c.note)".lowercased()
            return words.allSatisfy { hay.contains($0) }
        }
        let exact: (Command.Choice) -> Bool = { !q.isEmpty && ($0.label.lowercased() == q || $0.value.lowercased() == q) }
        return found.filter(exact) + found.filter { !exact($0) }
    }

    /// The commands to go by: a saved prompt with a command's name keeps it.
    static func open(_ commands: [Command], _ prompts: [SavedPrompt]) -> [Command] {
        commands.filter { c in !prompts.contains { $0.name.lowercased() == c.name } }
    }

    /// Does what the box holds if it is a command, and empties the box.
    @MainActor static func run(_ text: Binding<String>, _ commands: [Command]) -> Outcome {
        guard let (command, rest) = parse(text.wrappedValue, commands) else { return .no }
        if command.must, rest.isEmpty {
            text.wrappedValue = "/\(command.name) "
            return .ran
        }
        var value = rest
        if let choices = command.choices {
            guard let found = match(rest, choices()).first else { return .stuck("No \(command.name) matches “\(rest)”.") }
            value = found.value
        }
        text.wrappedValue = ""
        command.run(value)
        return .ran
    }

    /// What a new task would be asked, without the command in front of it.
    static func bare(_ text: String, _ commands: [Command]) -> String {
        let t = trim(text)
        // Only a name so far: there is nothing to ask yet.
        if t == "/" || split(t).map({ $0.rest == nil }) == true { return "" }
        return parse(t, commands)?.rest ?? t
    }

    private static func trim(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
}

extension Command {
    /// The permission modes: alone it switches, with text behind it the text goes along.
    static func modes(takes: String, run: @escaping (String, String) -> Void) -> [Command] {
        [("plan", "Plan only: it reads, changes nothing and ends with a plan"),
         ("ask", "Ask first: it checks with you before anything risky"),
         ("auto", "Auto mode: its own reviewer decides, and no sandbox when the request needs that"),
         ("bypass", "Bypass permissions: no sandbox and no questions")].map { mode, says in
            Command(name: mode, says: says, icon: Modes.icon[mode] ?? "hand.raised", takes: takes) { run(mode, $0) }
        }
    }

    /// The other screens.
    static func panes(_ go: @escaping (Route) -> Void) -> [Command] {
        [Command(name: "quota", also: ["limits"], says: "Open Quota and routing", icon: "gauge.with.needle") { _ in go(.quota) },
         Command(name: "usage", says: "Open the usage history", icon: "chart.bar") { _ in go(.insight(.usage)) },
         Command(name: "automations", also: ["schedule"], says: "Open schedules and watchers", icon: "clock") { _ in go(.automations) },
         Command(name: "memory", says: "Open what is remembered about each project", icon: "brain") { _ in go(.insight(.memory(nil))) },
         Command(name: "settings", says: "Open Settings", icon: "gearshape") { _ in go(.settings) }]
    }
}

#if os(macOS)
/// On a Mac a window that opens, or comes back to the front, can be typed in at once: its message box takes the
/// keyboard, unless something else in the window is being typed in or has text selected. (On an iPhone it would cover
/// half the screen with a keyboard.)
private struct KeyboardHome: ViewModifier {
    let typing: FocusState<Bool>.Binding
    /// Another box on the screen has the keyboard for now.
    let away: Bool
    @State private var window: NSWindow?

    func body(content: Content) -> some View {
        content
            .background(WindowFinder { window = $0 })
            .onAppear { if !away { typing.wrappedValue = true } }
            // As a window opens AppKit hands the keyboard to its first field, the search box: it is taken back once.
            .task(id: window) {
                guard let window, !away else { return }
                for wait in [0, 60, 250] {
                    try? await Task.sleep(for: .milliseconds(wait))
                    guard !Task.isCancelled, window.attachedSheet == nil else { return }
                    if (window.firstResponder as? NSText)?.string.isEmpty != false { typing.wrappedValue = true }
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { note in
                guard let window, !away, note.object as? NSWindow === window, !(window.firstResponder is NSText) else { return }
                typing.wrappedValue = true
            }
            // AppKit selects all of a field's text as it gets the keyboard, and the next key would wipe a draft:
            // the cursor goes after it instead.
            .task(id: typing.wrappedValue) {
                guard typing.wrappedValue else { return }
                for wait in [0, 40, 120] {
                    try? await Task.sleep(for: .milliseconds(wait))
                    guard !Task.isCancelled, let box = window?.firstResponder as? NSTextView else { continue }
                    let all = box.string.utf16.count
                    if all > 0, box.selectedRange().length == all { box.setSelectedRange(NSRange(location: all, length: 0)) }
                }
            }
    }
}

/// The window a view is in.
private struct WindowFinder: NSViewRepresentable {
    let found: (NSWindow?) -> Void

    final class Probe: NSView {
        var found: (NSWindow?) -> Void = { _ in }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            let window = window
            Task { @MainActor [found] in found(window) }
        }
    }

    func makeNSView(context: Context) -> Probe {
        let probe = Probe()
        probe.found = found
        return probe
    }

    func updateNSView(_ view: Probe, context: Context) {}
}
#endif

extension View {
    /// This message box is where the keyboard goes when the window opens or comes back (Mac only).
    func keyboardHome(_ typing: FocusState<Bool>.Binding, away: Bool = false) -> some View {
        #if os(macOS)
        modifier(KeyboardHome(typing: typing, away: away))
        #else
        self
        #endif
    }
}
