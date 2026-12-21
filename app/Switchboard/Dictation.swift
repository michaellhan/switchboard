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
    /// How loud the microphone is right now, 0 to 1.
    @Published private(set) var level: Double = 0
    /// How loud it has been lately, oldest first, one a twelfth of a second or so (for the recording controls' wave).
    @Published private(set) var levels = Dictation.quiet
    /// When the press started it, for the recording controls' clock.
    @Published private(set) var began: Date?
    /// Sound is coming in from the microphone: true from the first of it, not from the press.
    @Published private(set) var capturing = false
    /// The user is currently holding the mic button down (press-and-hold to talk).
    @Published var holding = false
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
    /// Looked up ahead of the press (`prepare`), so a press doesn't wait for them: the recogniser's language, and
    /// whether its model is on this device.
    private var locale: Locale?
    private var installed = false
    private var prepared = false

    static let quiet = [Double](repeating: 0, count: 48)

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

    /// Done when a composer appears, so the press itself has nothing to look up: where the microphone is already
    /// allowed, the recogniser's language and whether its model is here. It asks nothing and opens nothing.
    func prepare() async {
        guard !prepared, AVAudioApplication.shared.recordPermission == .granted else { return }
        guard #available(iOS 26, macOS 26, *), SpeechTranscriber.isAvailable else { return }
        prepared = true
        if locale == nil { locale = await Listener.locale() }
        if let locale, !installed { installed = !(await Listener(locale: locale, names: []).mustFetch()) }
    }

    /// Start listening for the button `id`, putting the words into `text` at the cursor.
    func start(for id: UUID, into text: Binding<String>, help: DictationHelp) async {
        drop()
        problem = nil
        problemFor = id
        // Claimed at once, so the recording controls show on the press and a second tap in the meantime stops it.
        owner = id
        began = Date()
        let gen = generation
        let here = { [weak self] in self?.generation == gen && self?.owner == id }
        if AVAudioApplication.shared.recordPermission != .granted {
            guard await AVAudioApplication.requestRecordPermission() else {
                if here() { fail("The microphone is off for Switchboard. Turn it on in \(Self.settings) › Privacy & Security › Microphone.") }
                return
            }
            guard here() else { return }
        }
        guard #available(iOS 26, macOS 26, *), SpeechTranscriber.isAvailable else {
            return fail("This \(Self.device) can't turn speech into text on its own, and Switchboard doesn't send your voice anywhere. Nothing was recorded.")
        }
        if locale == nil { locale = await Listener.locale() }
        guard let locale else {
            return fail("Dictation isn't available in \(Self.language(Locale.current)) on this \(Self.device).")
        }
        guard here() else { return }
        let listener = Listener(locale: locale, names: help.names)
        do {
            if !installed, await listener.mustFetch() {
                guard here() else { return }
                fetching = true
                defer { fetching = false }
                try await listener.fetch()
            }
            installed = true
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
                    self.levels.removeFirst()
                    self.levels.append(loud)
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
        levels = Self.quiet
        capturing = false
        began = nil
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
        levels = Self.quiet
        capturing = false
        began = nil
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
    /// `start` has got as far as it will: the recognisers are taking the sound, or it failed.
    private var settled = false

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
        // The microphone opens before anything else, so it hears from the press. What it hears is kept until the
        // recognisers are ready for it, a fraction of a second later.
        defer { settled = true }
        feed.hear(loud)
        #if os(iOS)
        try await Task.detached(priority: .userInitiated) {
            let audio = AVAudioSession.sharedInstance()
            // The ordinary mode, not .measurement: that one turns off the gain that makes a quiet voice loud enough.
            // AirPods record in their better quality where they can; a phone that won't take that gets the plain set.
            let plain: AVAudioSession.CategoryOptions = [.duckOthers, .defaultToSpeaker, .allowBluetoothHFP]
            do { try audio.setCategory(.playAndRecord, mode: .default, options: plain.union(.bluetoothHighQualityRecording)) } catch {
                try audio.setCategory(.playAndRecord, mode: .default, options: plain)
            }
            try? audio.setAllowHapticsAndSystemSoundsDuringRecording(true)
            try audio.setActive(true, options: .notifyOthersOnDeactivation)
        }.value
        guard !ended else { return }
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

        var modules: [any SpeechModule] = [words]
        // The second one only helps: without its model it is left out, and the model is fetched for the next time.
        if !names.isEmpty {
            if await AssetInventory.status(forModules: [named]) == .installed { modules.append(named) } else {
                let late = named
                Task.detached(priority: .utility) { try? await AssetInventory.assetInstallationRequest(supporting: [late])?.downloadAndInstall() }
            }
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules) else { throw Trouble(why: "this device has no sound format its recogniser takes.") }
        guard !ended else { return }
        let (stream, input) = AsyncStream.makeStream(of: AnalyzerInput.self)
        feed.open(to: format) { input.yield(AnalyzerInput(buffer: $0)) } end: { input.finish() }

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

    /// Turns the microphone off. What it already heard stays with the feed.
    private func closeMicrophone() {
        if let watching { NotificationCenter.default.removeObserver(watching) }
        watching = nil
        guard open else { return }
        open = false
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        #if os(iOS)
        Task.detached(priority: .utility) {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        #endif
    }

    private func close() {
        ended = true
        closeMicrophone()
        feed.close()
    }

    /// Closes the microphone and waits for the last words, though never long.
    func finish() async {
        // What was said right before the press is still on its way from the microphone; then it is off.
        if open { try? await Task.sleep(for: .milliseconds(180)) }
        closeMicrophone()
        // Stopped while the recognisers were still being set up: what the microphone kept waits for them rather
        // than being thrown away, though not for more than a few seconds. Nothing more is recorded meanwhile.
        for _ in 0..<60 where !settled && !ended { try? await Task.sleep(for: .milliseconds(50)) }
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
    /// What the microphone heard before the recognisers were ready: about ten seconds at most.
    private var waiting: [AVAudioPCMBuffer] = []
    private var closed = false

    /// The microphone is about to open: its loudness goes to `loud`, and what it hears is kept until `open`.
    func hear(_ loud: @escaping @Sendable (Double) -> Void) {
        lock.withLock { self.loud = loud }
    }

    /// The recognisers are ready: what was kept goes to them first.
    func open(to format: AVAudioFormat, give: @escaping (AVAudioPCMBuffer) -> Void, end: @escaping () -> Void) {
        lock.withLock {
            guard !closed else { return }
            (self.format, self.give, self.end) = (format, give, end)
            let kept = waiting
            waiting = []
            kept.forEach(pass)
        }
    }

    func close() {
        let end = lock.withLock {
            defer { (self.give, self.end, self.loud, self.converter, self.waiting, self.closed) = (nil, nil, nil, nil, [], true) }
            return self.end
        }
        end?()
    }

    func take(_ buffer: AVAudioPCMBuffer) {
        lock.withLock {
            guard !closed else { return }
            if let loud, let how = loudness(of: buffer) { loud(how) }
            if give == nil {
                // The engine reuses its buffers, so what is kept is a copy.
                if waiting.count < 500, let copy = Self.copy(buffer) { waiting.append(copy) }
                return
            }
            pass(buffer)
        }
    }

    /// Converted to the recognisers' format and handed on. Called with the lock held.
    private func pass(_ buffer: AVAudioPCMBuffer) {
        guard let format, let give else { return }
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

    private static func copy(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return nil }
        copy.frameLength = buffer.frameLength
        let from = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: buffer.audioBufferList))
        let to = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        for (a, b) in zip(from, to) {
            guard let source = a.mData, let target = b.mData else { continue }
            memcpy(target, source, Int(min(a.mDataByteSize, b.mDataByteSize)))
        }
        return copy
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
    /// A dedicated round action beside a composer's send button.
    var prominent = false
    /// The round button's width when prominent.
    var size: CGFloat = 48
    @EnvironmentObject private var store: Store
    @ObservedObject private var dictation = Dictation.shared
    @State private var id = UUID()
    @State private var over = false
    /// A press that is being held to talk.
    @State private var holding = false
    @State private var showProblem = false

    private var on: Bool { dictation.listening(for: id) }
    /// The recording controls are up: from the press, unless the speech model is still being fetched the first time.
    private var showing: Bool { on && !dictation.fetching }
    private var tidying: Bool { dictation.settling == id }
    private var says: String? { tidying ? "Tidying…" : on && dictation.fetching ? "Getting the speech model…" : nil }
    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 9, style: .continuous) }

    var body: some View {
        Button { if !holding { toggle() } } label: {
            if prominent {
                Group {
                    if says != nil {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "mic.fill").font(.system(size: size * 0.4, weight: .semibold))
                    }
                }
                .foregroundStyle(on ? Color.white : Theme.text)
                .frame(width: size, height: size)
                .background(on ? Theme.bad : Theme.text.opacity(over || tidying ? 0.17 : 0.11), in: Circle())
                .overlay(Circle().strokeBorder(Theme.text.opacity(on ? 0 : over ? 0.35 : 0.22), lineWidth: 1))
                .contentShape(Rectangle())
            } else {
                HStack(spacing: 6) {
                    if brief && says != nil {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: holding && on ? "mic.fill" : "mic")
                        if let says, !brief || dictation.fetching { Text(says).fontWeight(.medium) }
                    }
                }
                .frame(minWidth: brief ? 36 : nil, minHeight: brief ? 36 : nil)
                .font(.callout)
                .foregroundStyle(Theme.text)
                .padding(.horizontal, brief ? 4 : 8)
                .padding(.vertical, brief ? 4 : Theme.tap)
                .background(Theme.text.opacity(on || tidying ? 0.12 : over ? 0.07 : 0), in: shape)
                #if os(iOS)
                .frame(minWidth: brief ? 44 : nil, minHeight: brief ? 44 : nil)
                #endif
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .fixedSize()
        .onPointer { over = $0 }
        // Held for a moment it listens until let go; a plain tap is the button's own.
        .simultaneousGesture(
            LongPressGesture(minimumDuration: 0.35).sequenced(before: DragGesture(minimumDistance: 0))
                .onChanged { value in
                    guard case .second(true, _) = value, !holding else { return }
                    holding = true
                    dictation.holding = true
                    if !on { toggle() }
                }
                .onEnded { _ in
                    guard holding else { return }
                    dictation.holding = false
                    if on { dictation.stop() }
                    // The button's own tap may still arrive for this press: it is ignored until this clears.
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { holding = false }
                }
        )
        .background {
            #if os(macOS)
            // ⇧⌘D starts it from the keyboard, for the round one beside a send button.
            if prominent && !on {
                Button("Dictate") { toggle() }
                    .keyboardShortcut("d", modifiers: [.command, .shift])
                    .opacity(0)
                    .accessibilityHidden(true)
            }
            #endif
        }
        .background {
            // Esc stops it while it listens.
            if on {
                Button("Stop dictation") { dictation.stop() }
                    .keyboardShortcut(.cancelAction)
                    .opacity(0)
                    .accessibilityHidden(true)
            }
        }
        .help(says ?? (on ? "The microphone is on. Click or press Esc to stop" : (prominent ? "Dictate: click, hold while you talk, or press ⇧⌘D" : "Dictate (click, or hold while you talk)")))
        .accessibilityLabel(says ?? (on ? "Listening. Stop dictation" : "Dictate"))
        .accessibilityAddTraits(on ? .isSelected : [])
        .onChange(of: text) { dictation.changed(text, for: id) }
        .onChange(of: showing) { hearing = showing }
        .accessibilityHidden(showing)
        .onChange(of: dictation.problem) { showProblem = dictation.problem != nil && dictation.problemFor == id }
        .onDisappear {
            if holding { holding = false; dictation.holding = false }
            if on { dictation.stop() }
        }
        .task {
            await dictation.prepare()
            await store.loadDictationNames()
        }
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

/// The recording actions between the draft and the send button: cancel, the sound as it comes in, how long it has
/// been, and stop. Up from the press: until the first sound the wave is a row of dots.
struct DictationControls: View {
    @ObservedObject private var dictation = Dictation.shared
    @Environment(\.accessibilityReduceMotion) private var still
    @Environment(\.horizontalSizeClass) private var sizeClass

    var body: some View {
        let compact = sizeClass == .compact
        HStack(spacing: compact ? 6 : 10) {
            control("xmark", label: "Cancel dictation") { dictation.cancel() }
            HStack(spacing: compact ? 8 : 12) {
                wave
                clock
            }
            .frame(maxWidth: .infinity)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Listening")
            control("stop.fill", label: "Stop dictation") { dictation.stop() }
        }
    }

    /// The last few seconds of loudness, newest on the right, fading out on the left.
    private var wave: some View {
        let bar = Zoom.fit(3)
        return Color.clear
            .frame(minWidth: 0, maxWidth: .infinity)
            .frame(height: Zoom.fit(24))
            // Keep the fixed-width bars out of the control row's size calculation.
            .overlay(alignment: .trailing) {
                HStack(spacing: bar) {
                    ForEach(dictation.levels.indices, id: \.self) { index in
                        let lift = Self.lift(dictation.levels[index])
                        Capsule()
                            .fill(Theme.text.opacity(dictation.capturing ? 0.45 + 0.55 * lift : 0.25))
                            .frame(width: bar, height: bar + Zoom.fit(19) * lift)
                    }
                }
                .fixedSize(horizontal: true, vertical: false)
            }
            .clipped()
            .mask(LinearGradient(stops: [.init(color: .clear, location: 0), .init(color: .black, location: 0.18)], startPoint: .leading, endPoint: .trailing))
            .animation(still ? nil : .linear(duration: 0.08), value: dictation.levels)
    }

    private var clock: some View {
        TimelineView(.periodic(from: dictation.began ?? .now, by: 1)) { context in
            Text(Self.time(since: dictation.began, at: context.date))
                .font(.ui(13, weight: .medium).monospacedDigit())
                .foregroundStyle(Theme.muted)
        }
        .fixedSize()
    }

    /// A level as the bars show it: a quiet room stays flat, speech fills it.
    private static func lift(_ level: Double) -> Double { min(1, max(0, (level - 0.18) / 0.45)) }

    private static func time(since began: Date?, at now: Date) -> String {
        let seconds = max(0, Int(now.timeIntervalSince(began ?? now)))
        return String(format: "%d:%02d", seconds / 60, seconds % 60)
    }

    /// The same size as the send button beside them, so the row stays even.
    private func control(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.ui(13, weight: .semibold))
                .foregroundStyle(Theme.text)
                .frame(width: SendFace.size, height: SendFace.size)
                .background(Theme.text.opacity(0.07), in: Circle())
                #if os(iOS)
                .frame(width: 44, height: 44)
                #endif
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .help(label)
    }
}
