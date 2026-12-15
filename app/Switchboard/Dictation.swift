import SwiftUI
import Speech
@preconcurrency import AVFoundation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Dictation in the two composers: a microphone that turns speech into text in the box, where the cursor is, as the
// words are heard. The sound is recognised on the device and goes nowhere else, and nothing is written to disk. Two of
// Apple's recognisers listen at once: SpeechTranscriber, whose words are shown while you talk, and
// DictationTranscriber, which is weaker on ordinary words but can be told the names to expect (projects, tools). When
// you stop, the last words are settled, and the daemon's quick model reads what both heard and puts the text right
// (src/dictate.ts): misheard names, fillers, "no wait, I mean". That takes about half a second; it replaces the words
// only if they are still as they were put there.

/// What dictation asks of the daemon.
struct DictationHelp {
    /// Names to expect, best known first.
    let names: [String]
    /// The text as it was meant, from what the two recognisers heard and what stands before it; nil when it can't say.
    let fix: @MainActor (_ text: String, _ other: String, _ before: String) async -> String?
}

/// The one dictation that can run at a time (there is one microphone), shared by every composer's button.
@MainActor
final class Dictation: ObservableObject {
    static let shared = Dictation()

    /// The button that is listening, if any.
    @Published private(set) var owner: UUID?
    /// The button whose words are being put right, after it stopped listening.
    @Published private(set) var settling: UUID?
    /// How loud the microphone is right now, 0 to 1 (for the button's bars).
    @Published private(set) var level: Double = 0
    /// Sound is coming in from the microphone: true from the first of it, not from the press.
    @Published private(set) var capturing = false
    /// The system is fetching its speech model: the first time on this device only.
    @Published private(set) var fetching = false
    /// Why it didn't start or stopped, for the button that asked. Cleared when read or on the next start.
    @Published var problem: String?
    /// The button `problem` is for.
    private(set) var problemFor: UUID?

    /// The recording in progress.
    private var session: AnyObject?
    /// Counts recordings, so what one that was replaced still says is ignored.
    private var generation = 0
    private var finishing: Task<Void, Never>?

    /// The box being dictated into, where the words go in it, and what it read when they were last put there.
    private var target: Binding<String>?
    private var splice = Splice(text: "")
    private var heard = Heard()
    private var other = ""
    private var wrote = ""
    private var before = ""
    private var help = DictationHelp(names: []) { _, _, _ in nil }

    private init() {
        #if os(iOS)
        // Off the screen, not merely behind a system question: the first one is "may it use the microphone".
        NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { Dictation.shared.stop() }
        }
        NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { note in
            // A call, or another app taking the microphone.
            guard note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue else { return }
            MainActor.assumeIsolated { Dictation.shared.stop() }
        }
        #endif
    }

    func listening(for id: UUID) -> Bool { owner == id }
    /// Listening, or putting the last words right: what is in the box isn't the whole of it yet.
    var busy: Bool { owner != nil || settling != nil }

    /// Start listening for the button `id`, putting the words into `text` at the cursor.
    func start(for id: UUID, into text: Binding<String>, help: DictationHelp) async {
        drop()
        problem = nil
        problemFor = id
        // Claimed before the permission question is answered, so a second tap in the meantime stops it.
        owner = id
        let gen = generation
        let here = { [weak self] in self?.generation == gen && self?.owner == id }
        guard await AVAudioApplication.requestRecordPermission() else {
            if here() { fail("The microphone is off for Switchboard. Turn it on in \(Self.settings) › Privacy & Security › Microphone.") }
            return
        }
        guard here() else { return }
        guard #available(iOS 26, macOS 26, *), SpeechTranscriber.isAvailable else {
            return fail("This \(Self.device) can't turn speech into text on its own, and Switchboard doesn't send your voice anywhere. Nothing was recorded.")
        }
        guard let locale = await Listener.locale() else {
            return fail("Dictation isn't available in \(Self.language(Locale.current)) on this \(Self.device).")
        }
        let listener = Listener(locale: locale, names: help.names)
        do {
            if await listener.mustFetch() {
                guard here() else { return }
                fetching = true
                defer { fetching = false }
                try await listener.fetch()
            }
            guard here() else { return }
        } catch {
            if here() { fail("The \(Self.device) couldn't download its speech model. Check the connection and try again. (\(error.localizedDescription))") }
            return
        }
        target = text
        self.help = help
        heard = Heard()
        other = ""
        anchor()
        session = listener
        do {
            // The microphone opens first and what it hears waits for the recognisers, so the first words aren't lost.
            try await listener.start(loud: { [weak self] loud in
                Task { @MainActor in
                    guard let self, here() else { return }
                    self.level = loud
                    if !self.capturing { self.capturing = true }
                }
            }, said: { [weak self] piece, final, named in
                guard let self, self.generation == gen else { return }
                if named { self.other += (self.other.isEmpty ? "" : " ") + piece } else { self.got(piece, final: final) }
            }, broke: { [weak self] why in
                if here() { self?.fail(why) }
            })
        } catch {
            if here() { fail("The microphone couldn't be started: \(error.localizedDescription)") } else { listener.cancel() }
            return
        }
        // Stopped while the recognisers were starting.
        if !here(), settling != id { listener.cancel() }
    }

    /// Stop listening. The last words still arrive, and then the text is put right.
    func stop() {
        guard let id = owner else { return }
        owner = nil
        level = 0
        capturing = false
        guard #available(iOS 26, macOS 26, *), let listener = session as? Listener, let target else { drop(); return }
        settling = id
        let gen = generation
        finishing = Task {
            await listener.finish()
            guard gen == generation else { return }
            let said = heard.text, box = wrote, place = splice
            if !said.isEmpty, target.wrappedValue == box {
                let better = await help.fix(said, heard.marked ? "" : other, place.prefix)
                // Typed into, sent or cleared meanwhile: it stays as it is.
                if gen == generation, let better, better != said, target.wrappedValue == box, splice == place { put(place.text(with: better)) }
            }
            if gen == generation { over() }
        }
    }

    /// Stop listening and wait for the text to be complete, for a message that is sent while it is being dictated.
    func finish() async {
        stop()
        await finishing?.value
    }

    /// The box changed. If dictation didn't do it, someone typed (the next words go where the cursor is now) or
    /// the message was sent (an empty box ends it).
    func changed(_ text: String, for id: UUID) {
        guard owner == id || settling == id, target != nil, text != wrote else { return }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { drop(); return }
        heard.mark()
        anchor()
    }

    /// Discards the current dictation while preserving the draft at the last edit.
    func cancel() {
        guard owner != nil else { return }
        if target?.wrappedValue == wrote { put(before) }
        drop()
    }

    /// Ends it at once. What is in the box stays as it is.
    func drop() {
        if #available(iOS 26, macOS 26, *), let listener = session as? Listener { listener.cancel() }
        finishing?.cancel()
        over()
    }

    private func over() {
        generation += 1
        owner = nil
        settling = nil
        finishing = nil
        session = nil
        target = nil
        level = 0
        capturing = false
        fetching = false
    }

    private func fail(_ why: String) {
        let id = problemFor
        drop()
        problemFor = id
        problem = why
    }

    /// Where the words go: at the cursor of the box that has the keyboard, when that is this box; else at its end.
    private func anchor() {
        guard let target else { return }
        let text = target.wrappedValue
        splice = Splice(text: text, caret: Caret.range(in: text))
        wrote = text
        before = text
    }

    private func got(_ piece: String, final: Bool) {
        guard let target else { return }
        // Changed without `changed` being told (the button's view is gone, say): same rules.
        if target.wrappedValue != wrote, let id = owner ?? settling { changed(target.wrappedValue, for: id) }
        guard self.target != nil else { return }
        heard.take(piece, final: final)
        put(splice.text(with: heard.text))
    }

    private func put(_ text: String) {
        guard let target, text != target.wrappedValue else { return }
        wrote = text
        target.wrappedValue = text
    }

    #if os(macOS)
    private static let device = "Mac"
    private static let settings = "System Settings"
    #else
    private static let device = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
    private static let settings = "Settings"
    #endif

    private static func language(_ locale: Locale) -> String {
        Locale.current.localizedString(forIdentifier: locale.identifier) ?? locale.identifier
    }
}

/// One recording: the microphone, and the two recognisers it feeds.
@available(iOS 26, macOS 26, *)
@MainActor
private final class Listener {
    private let words: SpeechTranscriber
    private let named: DictationTranscriber
    private let names: [String]
    private let engine = AVAudioEngine()
    private let feed = Feed()
    private var analyzer: SpeechAnalyzer?
    private var results: [Task<Void, Never>] = []
    private var watching: (any NSObjectProtocol)?
    private var open = false, ended = false

    init(locale: Locale, names: [String]) {
        self.names = names
        words = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])
        named = DictationTranscriber(locale: locale, contentHints: [], transcriptionOptions: [.punctuation], reportingOptions: [], attributeOptions: [])
    }

    /// This device's language if the recogniser has it, else English.
    static func locale() async -> Locale? {
        if let own = await SpeechTranscriber.supportedLocale(equivalentTo: Locale.current) { return own }
        return await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en-US"))
    }

    func mustFetch() async -> Bool { await AssetInventory.status(forModules: [words]) != .installed }
    func fetch() async throws { try await AssetInventory.assetInstallationRequest(supporting: [words])?.downloadAndInstall() }

    /// `said`: a piece of text, whether it is settled, and whether it comes from the recogniser that knows the names.
    func start(loud: @escaping @Sendable (Double) -> Void, said: @escaping @MainActor (String, Bool, Bool) -> Void, broke: @escaping @MainActor (String) -> Void) async throws {
        var modules: [any SpeechModule] = [words]
        // The second one only helps: without its model it is left out, and the model is fetched for the next time.
        if !names.isEmpty {
            if await AssetInventory.status(forModules: [named]) == .installed { modules.append(named) } else {
                let late = named
                Task.detached(priority: .utility) { try? await AssetInventory.assetInstallationRequest(supporting: [late])?.downloadAndInstall() }
            }
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules) else { throw Trouble(why: "this device has no sound format its recogniser takes.") }
        let (stream, input) = AsyncStream.makeStream(of: AnalyzerInput.self)
        feed.open(to: format, loud: loud) { input.yield(AnalyzerInput(buffer: $0)) } end: { input.finish() }
        guard !ended else { return }

        #if os(iOS)
        let audio = AVAudioSession.sharedInstance()
        // The ordinary mode, not .measurement: that one turns off the gain that makes a quiet voice loud enough.
        // AirPods record in their better quality where they can; a phone that won't take that gets the plain set.
        let plain: AVAudioSession.CategoryOptions = [.duckOthers, .defaultToSpeaker, .allowBluetoothHFP]
        do { try audio.setCategory(.playAndRecord, mode: .default, options: plain.union(.bluetoothHighQualityRecording)) } catch {
            try audio.setCategory(.playAndRecord, mode: .default, options: plain)
        }
        try? audio.setAllowHapticsAndSystemSoundsDuringRecording(true)
        try audio.setActive(true, options: .notifyOthersOnDeactivation)
        #endif
        open = true
        try listen()
        // Headphones put in or taken out change the microphone: carry on with the new one.
        watching = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.open else { return }
                do { try self.listen() } catch { broke("The microphone changed and couldn't be started again: \(error.localizedDescription)") }
            }
        }

        let analyzer = SpeechAnalyzer(modules: modules, options: .init(priority: .userInitiated, modelRetention: .lingering))
        self.analyzer = analyzer
        let context = AnalysisContext()
        context.contextualStrings[.general] = names
        try? await analyzer.setContext(context)
        results.append(Task { [words] in
            do { for try await r in words.results { said(String(r.text.characters), r.isFinal, false) } } catch {
                if !Task.isCancelled { broke("Dictation stopped: \(error.localizedDescription)") }
            }
        })
        if modules.count > 1 {
            results.append(Task { [named] in
                do { for try await r in named.results where r.isFinal { said(String(r.text.characters), true, true) } } catch {}
            })
        }
        try await analyzer.start(inputSequence: stream)
    }

    /// (Re)connects the microphone as it is now.
    private func listen() throws {
        let input = engine.inputNode
        input.removeTap(onBus: 0)
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw Trouble(why: "no microphone was found.") }
        Self.tap(input, format: format, feed: feed)
        engine.prepare()
        try engine.start()
    }

    /// Made outside the main actor: the block runs on the audio thread.
    nonisolated private static func tap(_ node: AVAudioInputNode, format: AVAudioFormat, feed: Feed) {
        node.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in feed.take(buffer) }
    }

    private func close() {
        ended = true
        if let watching { NotificationCenter.default.removeObserver(watching) }
        watching = nil
        guard open else { feed.close(); return }
        open = false
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        feed.close()
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    /// Closes the microphone and waits for the last words, though never long.
    func finish() async {
        // What was said right before the press is still on its way from the microphone.
        if open { try? await Task.sleep(for: .milliseconds(180)) }
        close()
        guard let analyzer else { return }
        let late = Task { try? await Task.sleep(for: .seconds(2.5)); if !Task.isCancelled { await analyzer.cancelAndFinishNow() } }
        try? await analyzer.finalizeAndFinishThroughEndOfInput()
        for r in results { await r.value }
        late.cancel()
    }

    func cancel() {
        close()
        results.forEach { $0.cancel() }
        if let analyzer { Task { await analyzer.cancelAndFinishNow() } }
    }

    private struct Trouble: LocalizedError {
        let why: String
        var errorDescription: String? { why }
    }
}

/// Turns the microphone's sound into what the recognisers take. Used from the audio thread.
private final class Feed: @unchecked Sendable {
    private let lock = NSLock()
    private var format: AVAudioFormat?
    private var converter: AVAudioConverter?
    private var give: ((AVAudioPCMBuffer) -> Void)?
    private var end: (() -> Void)?
    private var loud: (@Sendable (Double) -> Void)?
    private var count = 0

    func open(to format: AVAudioFormat, loud: @escaping @Sendable (Double) -> Void, give: @escaping (AVAudioPCMBuffer) -> Void, end: @escaping () -> Void) {
        lock.withLock { (self.format, self.loud, self.give, self.end) = (format, loud, give, end) }
    }

    func close() {
        let end = lock.withLock { defer { (self.give, self.end, self.loud, self.converter) = (nil, nil, nil, nil) }; return self.end }
        end?()
    }

    func take(_ buffer: AVAudioPCMBuffer) {
        lock.withLock {
            guard let format, let give else { return }
            if let loud, let how = loudness(of: buffer) { loud(how) }
            // The microphone's own format can change on the way (other headphones).
            if converter?.inputFormat != buffer.format { converter = AVAudioConverter(from: buffer.format, to: format) }
            guard let converter,
                  let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(Double(buffer.frameLength) * format.sampleRate / buffer.format.sampleRate) + 64)
            else { return }
            var given = false, error: NSError?
            converter.convert(to: out, error: &error) { _, status in
                status.pointee = given ? .noDataNow : .haveData
                defer { given = true }
                return given ? nil : buffer
            }
            if error == nil, out.frameLength > 0 { give(out) }
        }
    }

    /// How loud a buffer is, 0 to 1, reported for one buffer in four (about a dozen times a second).
    private func loudness(of buffer: AVAudioPCMBuffer) -> Double? {
        count &+= 1
        guard count % 4 == 0, let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return nil }
        var sum: Float = 0
        for i in 0..<Int(buffer.frameLength) { sum += samples[i] * samples[i] }
        let db = 10 * log10(max(sum / Float(buffer.frameLength), 1e-9))
        return Double(min(1, max(0, (db + 50) / 40))) // -50 dB is quiet, -10 dB is loud
    }
}

/// Where the cursor is in the text box that has the keyboard.
enum Caret {
    /// The cursor (or selection) as UTF-16 offsets, when the focused box holds exactly `text`; nil otherwise.
    @MainActor static func range(in text: String) -> Range<Int>? {
        #if os(macOS)
        guard let view = NSApp.keyWindow?.firstResponder as? NSTextView, view.string == text else { return nil }
        let r = view.selectedRange()
        guard r.location != NSNotFound else { return nil }
        return r.location..<(r.location + r.length)
        #else
        guard let box = UIResponder.focused as? UITextInput, let picked = box.selectedTextRange,
              let all = box.textRange(from: box.beginningOfDocument, to: box.endOfDocument), box.text(in: all) == text
        else { return nil }
        let from = box.offset(from: box.beginningOfDocument, to: picked.start), to = box.offset(from: box.beginningOfDocument, to: picked.end)
        return from <= to ? from..<to : nil
        #endif
    }
}

#if os(iOS)
private extension UIResponder {
    private static weak var found: UIResponder?

    /// The view that has the keyboard: an action sent to nobody in particular lands on it.
    static var focused: UIResponder? {
        found = nil
        UIApplication.shared.sendAction(#selector(sbNoteFocus(_:)), to: nil, from: nil, for: nil)
        return found
    }

    @objc private func sbNoteFocus(_ sender: Any?) { UIResponder.found = self }
}
#endif

/// Tap the microphone to dictate, or hold it and release to stop.
struct MicButton: View {
    @Binding var text: String
    /// The composer is showing its recording controls.
    @Binding var hearing: Bool
    /// Beside the text rather than under it: it doesn't widen to say what the box says too.
    var brief = false
    @EnvironmentObject private var store: Store
    @ObservedObject private var dictation = Dictation.shared
    @State private var id = UUID()
    @State private var over = false
    /// A press that is being held to talk.
    @State private var holding = false
    @State private var showProblem = false

    private var on: Bool { dictation.listening(for: id) }
    private var live: Bool { on && dictation.capturing }
    private var tidying: Bool { dictation.settling == id }
    private var says: String? { live ? "Listening" : tidying ? "Tidying…" : !on ? nil : dictation.fetching ? "Getting the speech model…" : "Starting…" }
    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 9, style: .continuous) }

    var body: some View {
        Button { if !holding { toggle() } } label: {
            HStack(spacing: 6) {
                Image(systemName: "mic")
                if let says, !brief || dictation.fetching { Text(says).fontWeight(.medium) }
            }
            .frame(minWidth: brief ? 28 : nil, minHeight: brief ? 28 : nil)
            .font(.callout)
            .foregroundStyle(Theme.text)
            .padding(.horizontal, 8)
            .padding(.vertical, Theme.tap)
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .fixedSize()
        .background(Theme.text.opacity(on || tidying ? 0.1 : over ? 0.07 : 0), in: shape)
        .onPointer { over = $0 }
        // Held for a moment it listens until let go; a plain tap is the button's own.
        .simultaneousGesture(
            LongPressGesture(minimumDuration: 0.35).sequenced(before: DragGesture(minimumDistance: 0))
                .onChanged { value in
                    guard case .second(true, _) = value, !holding else { return }
                    holding = true
                    if !on { toggle() }
                }
                .onEnded { _ in
                    guard holding else { return }
                    if on { dictation.stop() }
                    // The button's own tap may still arrive for this press: it is ignored until this clears.
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { holding = false }
                }
        )
        .background {
            // Esc stops it while it listens.
            if on {
                Button("Stop dictation") { dictation.stop() }
                    .keyboardShortcut(.cancelAction)
                    .opacity(0)
                    .accessibilityHidden(true)
            }
        }
        .help(live ? "The microphone is on. Click or press Esc to stop" : on ? "Starting the microphone. Click or press Esc to stop" : "Dictate (click, or hold while you talk)")
        .accessibilityLabel(live ? "Listening. Stop dictation" : on ? "Starting. Stop dictation" : tidying ? "Tidying the dictated text" : "Dictate")
        .accessibilityAddTraits(on ? .isSelected : [])
        .onChange(of: text) { dictation.changed(text, for: id) }
        .onChange(of: live) { hearing = live }
        .accessibilityHidden(live)
        .onChange(of: dictation.problem) { showProblem = dictation.problem != nil && dictation.problemFor == id }
        .onDisappear { if on { dictation.stop() } }
        .task { await store.loadDictationNames() }
        .popover(isPresented: $showProblem, arrowEdge: .top) {
            Text(dictation.problem ?? "")
                .font(.callout)
                .foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 300, alignment: .leading)
                .padding(14)
                .presentationCompactAdaptation(.popover)
        }
    }

    private func toggle() {
        if on { dictation.stop() } else { Task { await dictation.start(for: id, into: $text, help: store.dictationHelp) } }
    }
}

/// The recording actions between the draft and the send button.
struct DictationControls: View {
    @ObservedObject private var dictation = Dictation.shared
    @Environment(\.accessibilityReduceMotion) private var still

    private static let profile: [Double] = [
        0, 0, 0, 0, 0, 0.15, 0.75, 0.9, 1, 1, 0.75, 0.12, 0, 0.6, 0.74, 0.65,
        0.4, 0.62, 0.68, 0.7, 0.25, 0.15, 0.51, 0.23, 0.67, 0.56, 0.5, 0.47, 0.35, 0.22
    ]

    var body: some View {
        let loudness = min(1, max(0, (dictation.level - 0.18) / 0.4))
        let level = still && loudness > 0 ? 0.65 : loudness
        HStack(spacing: 10) {
            control("xmark", label: "Cancel dictation") { dictation.cancel() }
            HStack(spacing: 2) {
                ForEach(Self.profile.indices, id: \.self) { index in
                    let lift = level * Self.profile[index]
                    Capsule()
                        .fill(Theme.text.opacity(0.55 + 0.45 * lift))
                        .frame(maxWidth: 4)
                        .frame(height: 3 + 19 * lift)
                        .frame(maxWidth: .infinity)
                }
            }
            .frame(maxWidth: 290)
            .frame(maxWidth: .infinity)
            .frame(height: 24)
            .animation(still ? nil : .easeOut(duration: 0.12), value: level)
            .accessibilityLabel("Listening")
            control("stop.fill", label: "Stop dictation") { dictation.stop() }
        }
    }

    private func control(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(Theme.text)
                .frame(width: 44, height: 44)
                .background(Theme.text.opacity(0.045), in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .help(label)
    }
}
