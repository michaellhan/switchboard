import Security
import SwiftUI
import UserNotifications
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Where the daemon is and the token for it. Readable without the Store, because a notification's Allow or Deny
/// button can run the app in the background with no window, and so no Store, at all.
struct Creds: Equatable {
    let server: String
    let token: String

    init?(server: String, token: String) {
        guard URL(string: server)?.host != nil else { return nil }
        self.server = server
        self.token = token
    }

    /// What the app would start with: this Mac's client.json, else the saved address and the keychain's token.
    static func saved() -> Creds? {
        #if os(macOS)
        let path = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".switchboard/client.json")
        if let d = try? Data(contentsOf: path),
           let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
           let url = (j["url"] ?? j["server"] ?? j["daemon"] ?? j["base"]) as? String {
            return Creds(server: url, token: j["token"] as? String ?? "")
        }
        #endif
        return Creds(server: UserDefaults.standard.string(forKey: "server") ?? "", token: Keychain.get())
    }

    /// POST a JSON body; the answer as a dictionary. Throws what the server said for anything but a 2xx.
    @discardableResult
    func post(_ path: String, _ body: [String: Any], timeout: TimeInterval = 20) async throws -> [String: Any] {
        guard let url = URL(string: (server.hasSuffix("/") ? String(server.dropLast()) : server) + path) else { throw APIError(message: "Set the server address in Settings.") }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = "POST"
        req.setValue(token, forHTTPHeaderField: "x-sb-token")
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, resp) = try await URLSession.shared.data(for: req)
        let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            if code == 401 { throw APIError(message: "The token was rejected. Check it in Settings.") }
            if code == 404 { throw APIError(message: "The server doesn't know about push yet. Update switchboard on the Mac that runs it.") }
            throw APIError(message: json["error"] as? String ?? "The server answered \(code).")
        }
        return json
    }

    /// The token is saved readable only while the phone is unlocked. Deny works from the lock screen, so it has to
    /// be readable there too (after the first unlock since the phone started).
    static func relaxKeychain() {
        #if os(iOS)
        let item: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.mhan.switchboard", kSecAttrAccount as String: "token"]
        SecItemUpdate(item as CFDictionary, [kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock] as CFDictionary)
        #endif
    }
}

/// Apple push: asks the system for this device's push token, hands it to the daemon, and takes it back when
/// notifications are switched off. With it the daemon can say a task finished or needs an OK while Switchboard
/// is closed; without it (no key on the server, or no push on this build) the app's own notifications carry on.
@MainActor
final class PushCenter: ObservableObject {
    static let shared = PushCenter()

    enum Phase: Equatable {
        /// Notifications are off, or no server is set.
        case off
        /// Waiting for the system's token, or for the server to take it.
        case asking
        /// The system gave no token, or the server refused it. The text says which.
        case unavailable(String)
        /// The server has this device but no Apple key to push with.
        case waiting
        case on
    }

    @Published private(set) var phase: Phase = .off
    @Published private(set) var testing = false
    /// What the last "Send a test" came to.
    @Published private(set) var testNote: String?

    /// The daemon is pushing to this device, so the app's own notifications for the same events stay quiet. Until
    /// this launch has heard from the server, what was true last time stands.
    var live: Bool { phase == .on || (phase == .asking && UserDefaults.standard.bool(forKey: Self.liveKey)) }

    private static let tokenKey = "pushToken", liveKey = "pushLive"
    private var deviceToken: String? = UserDefaults.standard.string(forKey: PushCenter.tokenKey)
    private var creds: Creds?
    /// Where the token was last sent in this run.
    private var sent: (creds: Creds, token: String, at: Date)?
    private var watching = false

    /// The server in use: what the Store last said, else what is saved on the device.
    var target: Creds? { creds ?? Creds.saved() }

    /// Bring push in line with the settings: called at launch, when the server or token changes, and when
    /// notifications are switched on or off.
    func sync(server: String? = nil, token: String? = nil) async {
        if let server, let token { creds = Creds(server: server, token: token) }
        guard Self.built else { return }
        watch()
        guard await Notifier.shared.recheck(), let target else { await remove(); return }
        Creds.relaxKeychain()
        if phase == .off { phase = .asking }
        // The system answers through the app delegate, with the same token as last time or a new one.
        #if os(macOS)
        NSApplication.shared.registerForRemoteNotifications()
        #else
        UIApplication.shared.registerForRemoteNotifications()
        #endif
        if let deviceToken, sent?.creds != target || sent?.token != deviceToken { await send() }
    }

    /// The system's token for this device and app.
    func registered(_ data: Data) async {
        let hex = data.map { String(format: "%02x", $0) }.joined()
        let changed = hex != deviceToken
        deviceToken = hex
        UserDefaults.standard.set(hex, forKey: Self.tokenKey)
        guard await Notifier.shared.recheck() else { await remove(); return }
        if changed || sent?.token != hex || sent?.creds != target { await send() }
    }

    /// The system has no token to give: a build without the push entitlement, or no connection to Apple.
    func failed(_ error: Error) {
        guard deviceToken == nil else { return } // the one from last time still works
        phase = .unavailable("This copy of Switchboard can't get push from Apple (\(error.localizedDescription)). You are still told while Switchboard is open.")
        setLive(false)
    }

    private func send() async {
        guard let target, let deviceToken else { return }
        // A different server: the old one should stop pushing here.
        if let old = sent, old.creds.server != target.server { _ = try? await old.creds.post("/api/devices/remove", ["token": old.token]) }
        do {
            let r = try await target.post("/api/devices", ["token": deviceToken, "platform": Self.platform, "env": Self.environment, "name": Self.deviceName])
            sent = (target, deviceToken, Date())
            let ready = r["configured"] as? Bool ?? false
            phase = ready ? .on : .waiting
            setLive(ready)
        } catch is URLError {
            // No connection just now: what was true last time stands, and the next time the app comes forward tries again.
            if phase != .on { phase = UserDefaults.standard.bool(forKey: Self.liveKey) ? .on : .unavailable("Can't reach switchboard to turn push on. It is tried again when you come back to the app.") }
        } catch {
            phase = .unavailable(error.localizedDescription)
            setLive(false)
        }
    }

    /// Notifications were switched off (or the server was cleared): the daemon forgets this device.
    private func remove() async {
        phase = .off
        testNote = nil
        setLive(false)
        guard let token = deviceToken else { return }
        deviceToken = nil
        UserDefaults.standard.removeObject(forKey: Self.tokenKey)
        #if os(macOS)
        NSApplication.shared.unregisterForRemoteNotifications()
        #else
        UIApplication.shared.unregisterForRemoteNotifications()
        #endif
        let from = sent?.creds ?? target
        sent = nil
        _ = try? await from?.post("/api/devices/remove", ["token": token])
    }

    func test() async {
        guard let target, let deviceToken, !testing else { return }
        testing = true
        defer { testing = false }
        do {
            try await target.post("/api/push/test", ["token": deviceToken])
            testNote = "Sent. It should arrive in a moment."
        } catch let e as URLError {
            testNote = "Can't reach switchboard (\(e.localizedDescription))"
        } catch {
            testNote = error.localizedDescription
        }
    }

    private func setLive(_ on: Bool) { UserDefaults.standard.set(on, forKey: Self.liveKey) }

    /// Coming back to the app checks in with the server again: it may have got its key since, or lost this device.
    private func watch() {
        guard !watching else { return }
        watching = true
        #if os(macOS)
        let name = NSApplication.didBecomeActiveNotification
        #else
        let name = UIApplication.didBecomeActiveNotification
        #endif
        NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
            Task { @MainActor in
                let me = PushCenter.shared
                if let at = me.sent?.at, me.phase == .on, Date().timeIntervalSince(at) < 600 { return }
                if me.phase == .off, !(await Notifier.shared.recheck()) { return }
                me.sent = nil
                await me.sync()
            }
        }
    }

    // MARK: What this device is

    private static var platform: String {
        #if os(macOS)
        "macos"
        #else
        "ios"
        #endif
    }

    private static var deviceName: String {
        #if os(macOS)
        Host.current().localizedName ?? "Mac"
        #else
        UIDevice.current.name
        #endif
    }

    #if os(macOS)
    /// What this build's signature says about push: "development", "production", or nil when it was built without it.
    private static let signedFor: String? = {
        guard let me = SecTaskCreateFromSelf(nil) else { return nil }
        return SecTaskCopyValueForEntitlement(me, "com.apple.developer.aps-environment" as CFString, nil) as? String
    }()
    #endif

    /// Whether this build can get push at all. The Mac app is normally built without the entitlement (see
    /// project.yml); then nothing is asked for and Settings shows no push row.
    static var built: Bool {
        #if os(macOS)
        signedFor != nil
        #else
        true
        #endif
    }

    /// Which of Apple's two push services this build's token belongs to. A build signed for development says so in
    /// the provisioning profile inside it; one from TestFlight or the App Store carries no profile and is production.
    static let environment: String = {
        #if os(macOS)
        return signedFor == "production" ? "production" : "development"
        #else
        // The profile is a signed envelope with a property list in the middle of it.
        if let data = try? Data(contentsOf: Bundle.main.bundleURL.appendingPathComponent("embedded.mobileprovision")),
           let from = data.range(of: Data("<?xml".utf8)), let to = data.range(of: Data("</plist>".utf8)), from.lowerBound < to.upperBound,
           let plist = try? PropertyListSerialization.propertyList(from: data[from.lowerBound..<to.upperBound], format: nil) as? [String: Any],
           let env = (plist["Entitlements"] as? [String: Any])?["aps-environment"] as? String {
            return env == "production" ? "production" : "development"
        }
        #if DEBUG
        return "development"
        #else
        return "production"
        #endif
        #endif
    }()
}

/// Allow or Deny, pressed on a notification: answered straight to the daemon, without opening the app.
enum ApprovalAnswer {
    static func send(_ approval: Int, allow: Bool, task: Int?) async {
        let word = allow ? "allow" : "deny"
        guard let creds = await PushCenter.shared.target else {
            await Notifier.shared.say(id: "answer-\(approval)", title: "Your answer wasn't sent", body: "Switchboard has no server set. Open it to answer.", task: task)
            return
        }
        do {
            let r = try await creds.post("/api/approvals/\(approval)/decide", ["decision": word])
            // Answered already (from another device, or it timed out): say so only if it went the other way.
            if r["ok"] as? Bool == false, let was = r["decision"] as? String, was != word {
                await Notifier.shared.say(id: "answer-\(approval)", title: "Already answered", body: was == "allow" ? "It had been allowed before you answered." : "It had been denied, or it timed out, before you answered.", task: task)
            }
        } catch {
            let why = (error as? URLError) != nil ? "Switchboard couldn't be reached." : error.localizedDescription
            await Notifier.shared.say(id: "answer-\(approval)", title: "Your answer wasn't sent", body: "\(why) Open Switchboard to \(word) it.", task: task)
        }
    }
}

// MARK: The app delegate: where the system hands over the push token

#if os(macOS)
final class PushAppDelegate: NSObject, NSApplicationDelegate {
    func application(_ application: NSApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in await PushCenter.shared.registered(deviceToken) }
    }

    func application(_ application: NSApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in PushCenter.shared.failed(error) }
    }
}

typealias PushDelegateAdaptor = NSApplicationDelegateAdaptor<PushAppDelegate>
#else
final class PushAppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in await PushCenter.shared.registered(deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in PushCenter.shared.failed(error) }
    }
}

typealias PushDelegateAdaptor = UIApplicationDelegateAdaptor<PushAppDelegate>
#endif

// MARK: Settings

/// The row under the notifications switch: whether push is on, and a button to try it.
struct PushRow: View {
    @ObservedObject private var push = PushCenter.shared

    var body: some View {
        if push.phase != .off {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Lamp(color: color, live: push.phase == .asking)
                    Text(title).font(.callout)
                    Spacer(minLength: 8)
                    if push.phase == .on {
                        Button(push.testing ? "Sending…" : "Send a test") { Task { await push.test() } }
                            .buttonStyle(QuietButton())
                            .disabled(push.testing)
                    }
                }
                if let note {
                    Text(note).font(.caption).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
                }
            }
            .accessibilityElement(children: .contain)
        }
    }

    private var title: String {
        switch push.phase {
        case .on: "Push is on"
        case .asking: "Turning push on…"
        case .waiting: "Push is waiting for the server"
        case .unavailable, .off: "Push is off"
        }
    }

    private var color: Color {
        switch push.phase {
        case .on: Theme.ok
        case .asking, .waiting: Theme.warn
        case .unavailable, .off: Theme.faint
        }
    }

    private var note: String? {
        switch push.phase {
        case .on: push.testNote
        case .waiting: "The Mac that runs switchboard has no Apple push key yet (the README says how to add one). Until then you are told only while Switchboard is open."
        case .unavailable(let why): why
        case .asking, .off: nil
        }
    }
}
