import SwiftUI
import Speech
import AVFoundation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Dictation in the two composers: a microphone that turns speech into text in the box, where the cursor is, as
// the words are heard. Recognition runs on the device (Apple's Speech framework, on-device only): the audio goes
// from the microphone to the recogniser and nowhere else, and nothing is written to disk. If this device can't
// recognise the language on its own, the button says so and doesn't listen.

/// The one dictation that can run at a time (there is one microphone), shared by every composer's button.
@MainActor
final class Dictation: ObservableObject {
    static let shared = Dictation()

    /// The button that is listening, if any.
    @Published private(set) var owner: UUID?
    /// How loud the microphone is right now, 0 to 1 (for the button's bars).
    @Published private(set) var level: Double = 0
    /// Sound is coming in from the microphone: true from the first of it, not from the press.
    @Published private(set) var capturing = false
    /// Why it didn't start or stopped, for the button that asked. Cleared when read or on the next start.
    @Published var problem: String?
    /// The button `problem` is for.
    private(set) var problemFor: UUID?

    private let engine = AVAudioEngine()
    private let feed = Feed()
    private var recognizer: SFSpeechRecognizer?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    /// Counts recognition requests, so an answer from one that was replaced is ignored.
    private var generation = 0
    /// Requests in a row that ended without hearing anything.
    private var strikes = 0
    private var startedAt = Date()

    /// The box being dictated into, where the words go in it, and what it read when they were last put there.
    private var target: Binding<String>?
    private var splice = Splice(text: "")
    private var heard = Heard()
    private var wrote = ""

    private init() {
        #if os(iOS)
        NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.stop() }
        }
        #endif
    }

    func listening(for id: UUID) -> Bool { owner == id }

    /// Start listening for the button `id`, putting the words into `text` at the cursor.
    func start(for id: UUID, into text: Binding<String>) async {
        stop()
        problem = nil
        problemFor = id
        // Claimed before the permission questions are answered, so a second tap in the meantime stops it.
        owner = id
        guard await permitted(), owner == id else { if owner == id { owner = nil }; return }
        guard let recognizer = SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer() else {
            return fail("Dictation isn't available in \(Self.language(Locale.current)) on this \(Self.device).")
        }
        // On the device or not at all: the audio is never sent to a server.
        guard recognizer.supportsOnDeviceRecognition else {
            return fail("This \(Self.device) can't take dictation in \(Self.language(recognizer.locale)) on its own, and Switchboard doesn't send your voice anywhere. Nothing was recorded.")
        }
        guard recognizer.isAvailable else { return fail("Dictation isn't available right now.") }
        self.recognizer = recognizer
        do {
            #if os(iOS)
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .measurement, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            #endif
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else { return fail("No microphone was found.") }
            input.removeTap(onBus: 0)
            Self.tap(input, format: format, feed: feed) { [weak self] loud in
                Task { @MainActor in
                    guard let self, self.owner != nil else { return }
                    self.level = loud
                    if !self.capturing { self.capturing = true }
                }
            }
            engine.prepare()
            try engine.start()
        } catch {
            return fail("The microphone couldn't be started: \(error.localizedDescription)")
        }
        target = text
        heard = Heard()
        strikes = 0
        anchor()
        listen()
    }

    /// Stop listening. What was heard stays in the box.
    func stop() {
        guard owner != nil else { return }
        owner = nil
        generation += 1
        feed.set(nil)
        if engine.isRunning { engine.stop() }
        engine.inputNode.removeTap(onBus: 0)
        request?.endAudio()
        task?.cancel()
        request = nil
        task = nil
        target = nil
        level = 0
        capturing = false
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    /// The box changed. If dictation didn't do it, someone typed (the next words go where the cursor is now) or
    /// the message was sent (an empty box ends it).
    func changed(_ text: String, for id: UUID) {
        guard owner == id, target != nil, text != wrote else { return }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { stop(); return }
        heard.mark()
        anchor()
    }

    private func fail(_ why: String) {
        let id = problemFor
        stop()
        owner = nil
        problemFor = id
        problem = why
    }

    /// Where the words go: at the cursor of the box that has the keyboard, when that is this box; else at its end.
    private func anchor() {
        guard let target else { return }
        let text = target.wrappedValue
        splice = Splice(text: text, caret: Caret.range(in: text))
        wrote = text
    }

    /// One recognition request. When it ends on its own (a long silence, or the recogniser gives up) and the
    /// button is still on, another takes over, so listening lasts until it is stopped.
    private func listen() {
        guard let recognizer, owner != nil else { return }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.requiresOnDeviceRecognition = true
        request.addsPunctuation = true
        self.request = request
        feed.set(request)
        generation += 1
        startedAt = Date()
        task = Self.recognise(recognizer, request, generation: generation) { [weak self] gen, said, ended, over in
            self?.got(gen, said: said, ended: ended, over: over)
        }
    }

    private func got(_ gen: Int, said: String?, ended: Bool, over: Bool) {
        guard gen == generation, owner != nil, let target else { return }
        if let said {
            // Changed without `changed` being told (the button's view is gone, say): same rules.
            if target.wrappedValue != wrote, let id = owner { changed(target.wrappedValue, for: id) }
            guard owner != nil else { return }
            heard.take(said, ended: ended)
            let text = splice.text(with: heard.text)
            if text != target.wrappedValue {
                wrote = text
                target.wrappedValue = text
            }
            if !said.isEmpty { strikes = 0 }
        }
        guard over else { return }
        heard.keep()
        // A request that dies at once, several times over, isn't going to work: stop rather than spin.
        if Date().timeIntervalSince(startedAt) < 1.5 { strikes += 1 } else { strikes = 0 }
        if strikes >= 3 { return fail("Dictation stopped: the recogniser isn't answering on this \(Self.device).") }
        listen()
    }

    private func permitted() async -> Bool {
        var speech = SFSpeechRecognizer.authorizationStatus()
        if speech == .notDetermined { speech = await Self.askSpeech() }
        guard speech == .authorized else {
            fail("Speech Recognition is off for Switchboard. Turn it on in \(Self.settings) › Privacy & Security › Speech Recognition.")
            return false
        }
        guard await AVAudioApplication.requestRecordPermission() else {
            fail("The microphone is off for Switchboard. Turn it on in \(Self.settings) › Privacy & Security › Microphone.")
            return false
        }
        return true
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

    // The callbacks below arrive on threads of the system's choosing (the audio one, for the tap). They are
    // made outside the main actor so nothing about them is tied to it, and hop over for anything they touch.

    nonisolated private static func askSpeech() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { done in SFSpeechRecognizer.requestAuthorization { done.resume(returning: $0) } }
    }

    nonisolated private static func tap(_ node: AVAudioInputNode, format: AVAudioFormat, feed: Feed, level: @escaping @Sendable (Double) -> Void) {
        node.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            feed.append(buffer)
            if let loud = feed.loudness(of: buffer) { level(loud) }
        }
    }

    nonisolated private static func recognise(_ recognizer: SFSpeechRecognizer, _ request: SFSpeechAudioBufferRecognitionRequest, generation: Int,
                                              then: @escaping @MainActor (Int, String?, Bool, Bool) -> Void) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            let said = result?.bestTranscription.formattedString
            let ended = result.map { $0.isFinal || $0.speechRecognitionMetadata != nil } ?? false
            let over = error != nil || (result?.isFinal ?? false)
            Task { @MainActor in then(generation, said, ended, over) }
        }
    }
}

/// Hands the microphone's audio to whichever recognition request is current. Used from the audio thread.
private final class Feed: @unchecked Sendable {
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var count = 0

    func set(_ request: SFSpeechAudioBufferRecognitionRequest?) {
        lock.lock()
        self.request = request
        lock.unlock()
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        let request = self.request
        lock.unlock()
        request?.append(buffer)
    }

    /// How loud a buffer is, 0 to 1, reported for one buffer in four (about a dozen times a second).
    func loudness(of buffer: AVAudioPCMBuffer) -> Double? {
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

/// The microphone in a composer, next to the paperclip. Tap to start, tap again (or Esc) to stop; or hold it
/// while talking and let go. Off, it is an outline like the buttons beside it. Pressed, it widens and says
/// "Starting…"; once sound comes in it is solid red and says "Listening", with bars that follow the voice.
struct MicButton: View {
    @Binding var text: String
    /// The microphone is on for this box, which then outlines itself.
    @Binding var hearing: Bool
    @ObservedObject private var dictation = Dictation.shared
    @Environment(\.accessibilityReduceMotion) private var still
    @State private var id = UUID()
    @State private var over = false
    /// A press that is being held to talk.
    @State private var holding = false
    @State private var showProblem = false

    private var on: Bool { dictation.listening(for: id) }
    private var live: Bool { on && dictation.capturing }
    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 9, style: .continuous) }

    var body: some View {
        Button { if !holding { toggle() } } label: {
            HStack(spacing: 6) {
                if live {
                    MicBars(level: still ? 0.4 : dictation.level)
                } else {
                    Image(systemName: "mic")
                }
                if on { Text(live ? "Listening" : "Starting…").fontWeight(.medium) }
            }
            .font(.callout)
            .foregroundStyle(live ? Theme.recInk : Theme.text)
            .padding(.horizontal, 8)
            .padding(.vertical, Theme.tap)
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .fixedSize()
        .background(live ? Theme.rec : Theme.text.opacity(on ? 0.1 : over ? 0.07 : 0), in: shape)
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
        .accessibilityLabel(live ? "Listening. Stop dictation" : on ? "Starting. Stop dictation" : "Dictate")
        .accessibilityAddTraits(on ? .isSelected : [])
        .onChange(of: text) { dictation.changed(text, for: id) }
        .onChange(of: live) { hearing = live }
        .onChange(of: dictation.problem) { showProblem = dictation.problem != nil && dictation.problemFor == id }
        .onDisappear { if on { dictation.stop() } }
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
        if on { dictation.stop() } else { Task { await dictation.start(for: id, into: $text) } }
    }
}

/// Four bars as tall as the voice is loud: short and still in a quiet room.
private struct MicBars: View {
    let level: Double
    private static let shape = [0.65, 1, 0.8, 0.5]

    var body: some View {
        // A quiet room reads about 0.15, someone talking at the desk 0.4 and up.
        let loud = min(1, max(0, (level - 0.18) / 0.4))
        HStack(spacing: 2) {
            ForEach(Self.shape.indices, id: \.self) { i in
                Capsule().frame(width: 2.5, height: 3.5 + 10.5 * loud * Self.shape[i])
            }
        }
        .frame(height: 14)
        .animation(.easeOut(duration: 0.12), value: loud)
        .accessibilityHidden(true)
    }
}
