import CryptoKit
import Foundation
import Security

// How this device reaches the daemon. Over the tailnet it uses the shared token. Once it has handed a public key
// over the tailnet, it can also reach the daemon through the door (src/features/gate.ts) — a public https address
// that answers only requests signed with that key, so iPhones, iPads and Macs all work even with Tailscale off.
// On iOS/iPadOS the private keys live in the Secure Enclave; on macOS they live in the login Keychain and
// sensitive actions ask for Touch ID or your Mac password.
//
// Everything the app and its extensions send goes through SBNet.send.

enum SBNet {
    /// Sends a request and returns the answer with its status. Throws URLError when nothing could be reached.
    static func send(_ path: String, method: String = "GET", body: Data? = nil, type: String? = nil, to c: SBCredentials,
                     timeout: TimeInterval = 15, progress: (@Sendable (Double) -> Void)? = nil) async throws -> (Data, Int) {
        let call = Call(path: path, method: method, body: body, type: type, timeout: timeout, progress: progress)
        guard let door = Door.saved, door.server == c.server else { return try await plain { try await direct(call, c) } }
        // The tailnet goes first only while it is known to work and the door is known not to.
        if Door.state.tailnetFirst {
            do { return try await direct(call, c) } catch let e as Missed {
                Door.state.tailnetFirst = false
                guard call.repeatable || !e.sent else { throw e.error }
            }
            return try await plain { try await Door.send(call, door) }
        }
        do {
            return try await Door.send(call, door)
        } catch let e as Missed {
            // Something that changes things is sent again only if it surely never left.
            guard call.repeatable || !e.sent else { throw e.error }
            var second = call
            second.timeout = min(call.timeout, call.repeatable ? 6 : call.timeout)
            do {
                let answer = try await direct(second, c)
                Door.state.tailnetFirst = true
                return answer
            } catch is Missed { throw e.error }
        }
    }

    /// What to say when nothing could be reached.
    static func unreachable(_ e: URLError) -> String {
        if Door.saved != nil { return "Can't reach switchboard (\(e.localizedDescription))" }
        return "Can't reach switchboard (\(e.localizedDescription)) Is this device on Tailscale?"
    }

    struct Call {
        let path: String, method: String, body: Data?, type: String?
        var timeout: TimeInterval
        let progress: (@Sendable (Double) -> Void)?
        var repeatable: Bool { method == "GET" }
    }

    /// No answer came. `sent` is false only when the request never left this device. Stays in here: callers get its URLError.
    struct Missed: Error { let error: URLError, sent: Bool }

    private static func plain<T>(_ work: () async throws -> T) async throws -> T {
        do { return try await work() } catch let e as Missed { throw e.error }
    }

    /// Straight to the daemon's own address, over the tailnet.
    static func overTailnet(_ path: String, method: String = "GET", body: Data? = nil, type: String? = nil, to c: SBCredentials, timeout: TimeInterval = 15) async throws -> (Data, Int) {
        try await plain { try await direct(Call(path: path, method: method, body: body, type: type, timeout: timeout, progress: nil), c) }
    }

    private static func direct(_ call: Call, _ c: SBCredentials) async throws -> (Data, Int) {
        let base = c.server.hasSuffix("/") ? String(c.server.dropLast()) : c.server
        guard let url = URL(string: base + call.path), url.host != nil else { throw SBError(message: "Set the server address in Settings.") }
        var req = URLRequest(url: url)
        req.setValue(c.token, forHTTPHeaderField: "x-sb-token")
        return try await run(req, call)
    }

    static func run(_ request: URLRequest, _ call: Call) async throws -> (Data, Int) {
        var req = request
        req.httpMethod = call.method
        req.timeoutInterval = call.timeout
        if let type = call.type { req.setValue(type, forHTTPHeaderField: "content-type") }
        let watch = Watch(call.progress)
        do {
            let (data, resp) = if let body = call.body {
                try await URLSession.shared.upload(for: req, from: body, delegate: watch)
            } else {
                try await URLSession.shared.data(for: req, delegate: watch)
            }
            return (data, (resp as? HTTPURLResponse)?.statusCode ?? 0)
        } catch let e as URLError {
            if e.code == .cancelled { throw e }
            throw Missed(error: e, sent: watch.left || !(watch.measured || Self.before.contains(e.code)))
        }
    }

    /// Failures that come before a request can go out.
    private static let before: Set<URLError.Code> = [
        .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .notConnectedToInternet, .secureConnectionFailed,
        .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot,
        .internationalRoamingOff, .dataNotAllowed, .callIsActive,
    ]
}

/// Hears how much of a body has gone out, and whether any of the request did.
private final class Watch: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let progress: (@Sendable (Double) -> Void)?
    private let lock = NSLock()
    private var _left = false, _measured = false
    var left: Bool { lock.withLock { _left } }
    /// The system told how far the request got.
    var measured: Bool { lock.withLock { _measured } }
    init(_ progress: (@Sendable (Double) -> Void)?) { self.progress = progress }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        lock.withLock { _left = true }
        guard totalBytesExpectedToSend > 0 else { return }
        progress?(min(1, Double(totalBytesSent) / Double(totalBytesExpectedToSend)))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        let started = metrics.transactionMetrics.contains { $0.requestStartDate != nil }
        lock.withLock { _measured = true; if started { _left = true } }
    }
}

enum Door {
    /// What this device keeps about the door. On iOS/iPadOS `key` and `presence` are the Secure Enclave's sealed
    /// copies; on macOS they are Keychain account tags pointing at P256 keys stored in the login Keychain.
    struct Saved: Codable, Equatable {
        /// The daemon this belongs to, as the app knows it.
        let server: String
        let url: String
        let id: String
        let key: Data
        let presence: Data?
    }

    private static var defaults: UserDefaults { SBShared.defaults ?? .standard }

    static var saved: Saved? {
        get { defaults.data(forKey: "door").flatMap { try? JSONDecoder().decode(Saved.self, from: $0) } }
        set { defaults.set(newValue.flatMap { try? JSONEncoder().encode($0) }, forKey: "door") }
    }

    /// The daemon took this device off its list. The app clears the address and the token the next time it looks.
    static var removed: Bool {
        get { defaults.bool(forKey: "doorRemoved") }
        set { defaults.set(newValue, forKey: "doorRemoved") }
    }

    /// Set by the app: asks for Face ID / Touch ID / password, then returns what signs with the second key. `again`
    /// asks even if that was confirmed a moment ago.
    static var unlock: (@Sendable (_ key: Data, _ reason: String, _ again: Bool) async throws -> @Sendable (Data) throws -> Data)?

    /// What is true for this run only.
    final class State: @unchecked Sendable {
        private let lock = NSLock()
        private var until = Date.distantPast, _stale = false, _offset = 0.0
        /// For a minute after the door failed where the tailnet worked.
        var tailnetFirst: Bool {
            get { lock.withLock { until > Date() } }
            set { lock.withLock { until = newValue ? Date().addingTimeInterval(60) : .distantPast } }
        }
        /// The door doesn't know this device's key any more: hand it over again.
        var stale: Bool { get { lock.withLock { _stale } } set { lock.withLock { _stale = newValue } } }
        /// How far the daemon's clock is ahead of this one, in seconds.
        var offset: Double { get { lock.withLock { _offset } } set { lock.withLock { _offset = newValue } } }
    }
    static let state = State()

    // MARK: Sending

    static func send(_ call: SBNet.Call, _ door: Saved) async throws -> (Data, Int) {
        guard let url = URL(string: door.url + call.path) else { throw SBError(message: "That address can't be used.") }
        let hash = SHA256.hash(data: call.body ?? Data()).map { String(format: "%02x", $0) }.joined()
        let query = url.query(percentEncoded: true).map { "?" + $0 } ?? ""
        var prove: (@Sendable (Data) throws -> Data)?
        var why = "", clocked = false, askedAgain = false

        while true {
            let time = String(Int(Date().timeIntervalSince1970 + state.offset)), nonce = UUID().uuidString
            let text = Data(["sb1", door.id, call.method, url.path(percentEncoded: true) + query, time, nonce, hash].joined(separator: "\n").utf8)
            var req = URLRequest(url: url)
            req.cachePolicy = .reloadIgnoringLocalCacheData
            for (k, v) in ["x-sb-device": door.id, "x-sb-time": time, "x-sb-nonce": nonce, "x-sb-body": hash] { req.setValue(v, forHTTPHeaderField: k) }
            do {
                req.setValue(try signMain(door.key, for: text).base64EncodedString(), forHTTPHeaderField: "x-sb-sig")
            } catch {
                // Not unlocked yet since it started, or a backup put on another device: the key stayed behind.
                state.stale = true
                throw SBNet.Missed(error: URLError(.cannotConnectToHost), sent: false)
            }
            if let sign = prove {
                do {
                    req.setValue(try sign(text).base64EncodedString(), forHTTPHeaderField: "x-sb-presence")
                } catch {
                    // The Secure Enclave didn't take an earlier confirmation (TKError -5, LAError -10): ask once more.
                    guard !askedAgain, let unlock, let sealed = door.presence else {
                        let e = error as NSError
                        throw SBError(message: "This device's key didn't accept confirmation, so nothing was sent. Try again, or make a new key in Settings with Tailscale on. (\(e.domain) \(e.code))")
                    }
                    askedAgain = true
                    prove = try await unlock(sealed, why, true)
                    continue
                }
            }

            let (data, code) = try await SBNet.run(req, call)
            let said = { (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:] }
            switch code {
            case 425 where !clocked:
                // This clock is off, or the daemon has just started: go by its time.
                guard let now = said()["now"] as? Double else { return (data, code) }
                clocked = true
                state.offset = now - Date().timeIntervalSince1970
            case 403 where prove == nil:
                guard let reason = said()["presence"] as? String, let sealed = door.presence else { return (data, code) }
                guard let unlock else { throw SBError(message: "This needs your approval. Open Switchboard to do it.") }
                why = reason
                prove = try await unlock(sealed, reason, false)
            case 404 where data.isEmpty:
                // The door knows no such key, so it did nothing with the request.
                state.stale = true
                throw SBNet.Missed(error: URLError(.cannotConnectToHost), sent: false)
            case 410 where said()["removed"] as? Bool == true:
                forget()
                removed = true
                SBShared.credentials = SBCredentials()
                throw SBError(message: "This device was removed from switchboard. Pair it again from Settings on another device.")
            case 502, 503, 504:
                // Answered by what stands in front of the door, or while the daemon restarts.
                if call.repeatable { throw SBNet.Missed(error: URLError(.cannotConnectToHost), sent: true) }
                return (data, code)
            default:
                return (data, code)
            }
        }
    }

    // MARK: Setting it up

    static func forget() {
        saved = nil
        state.tailnetFirst = false
        state.stale = false
        #if os(macOS)
        macKeychainSet("door.key", nil)
        macKeychainSet("door.presence", nil)
        #endif
    }

    /// Hands this device's public keys to the daemon, over the tailnet. Returns whether the door is open to it now;
    /// false when the daemon has no door.
    static func enrol(_ c: SBCredentials, name: String, platform: String) async throws -> Bool {
        let old = saved?.server == c.server ? saved : nil
        #if os(iOS)
        typealias Key = SecureEnclave.P256.Signing.PrivateKey
        // The same key again when it still works here, so the daemon's list keeps one line for this device.
        let kept = old.flatMap { try? Key(dataRepresentation: $0.key) }.flatMap { (try? $0.signature(for: Data("sb1".utf8))) == nil ? nil : $0 }
        let key = try kept ?? make([.privateKeyUsage])
        // Without a passcode on the device there is no such key; it is tried again the next time.
        let presence = (kept == nil ? nil : old?.presence).flatMap { try? Key(dataRepresentation: $0) } ?? (try? make(presenceFlags))
        let pubKey = key.publicKey.derRepresentation.base64EncodedString()
        let pubPresence = presence?.publicKey.derRepresentation.base64EncodedString()
        let savedKey = key.dataRepresentation
        let savedPresence = presence?.dataRepresentation
        #else
        let kept = old.flatMap { _ in macKeychainGet("door.key") }.flatMap { try? P256.Signing.PrivateKey(rawRepresentation: $0) }
        let key = kept ?? P256.Signing.PrivateKey()
        let keptPresence = kept == nil ? nil : macKeychainGet("door.presence").flatMap { try? P256.Signing.PrivateKey(rawRepresentation: $0) }
        let presence = keptPresence ?? P256.Signing.PrivateKey()
        let pubKey = key.publicKey.derRepresentation.base64EncodedString()
        let pubPresence: String? = presence.publicKey.derRepresentation.base64EncodedString()
        let savedKey = Data("door.key".utf8)
        let savedPresence: Data? = Data("door.presence".utf8)
        #endif

        var body: [String: Any] = ["key": pubKey, "name": name, "platform": platform]
        if let pubPresence { body["presence"] = pubPresence }
        let (data, code) = try await SBNet.overTailnet("/api/gate/devices", method: "POST", body: try JSONSerialization.data(withJSONObject: body), type: "application/json", to: c)
        let said = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        // Removed on the daemon, yet here with the token: a key of its own starts over.
        if code == 410 { forget(); return false }
        guard code == 200, said["on"] as? Bool == true, let id = said["id"] as? String, let url = said["url"] as? String, url.hasPrefix("https://") else { return false }
        #if os(macOS)
        macKeychainSet("door.key", key.rawRepresentation)
        macKeychainSet("door.presence", presence.rawRepresentation)
        #endif
        saved = Saved(server: c.server, url: url, id: id, key: savedKey, presence: savedPresence)
        removed = false
        state.stale = false
        return true
    }

    private static func signMain(_ keyData: Data, for text: Data) throws -> Data {
        #if os(iOS)
        return try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: keyData).signature(for: text).derRepresentation
        #else
        let account = String(decoding: keyData, as: UTF8.self)
        guard let raw = macKeychainGet(account.isEmpty ? "door.key" : account) else {
            throw SBError(message: "Missing signing key.")
        }
        return try P256.Signing.PrivateKey(rawRepresentation: raw).signature(for: text).derRepresentation
        #endif
    }

    #if os(iOS)
    /// Usable while the device is locked, once it has been unlocked since it started: a widget and Deny need that.
    private static func make(_ flags: SecAccessControlCreateFlags) throws -> SecureEnclave.P256.Signing.PrivateKey {
        try SecureEnclave.P256.Signing.PrivateKey(accessControl: access(flags))
    }

    private static let presenceFlags: SecAccessControlCreateFlags = [.privateKeyUsage, .userPresence]
    /// What the second key asks for before it signs. Face ID is asked for exactly this (Presence.swift).
    static func presenceAccess() throws -> SecAccessControl { try access(presenceFlags) }

    private static func access(_ flags: SecAccessControlCreateFlags) throws -> SecAccessControl {
        guard let a = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, flags, nil) else { throw SBError(message: "This device couldn't make a key.") }
        return a
    }
    #else
    static func macKeychainGet(_ account: String) -> Data? {
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.mhan.switchboard.door",
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
        ]
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess else { return nil }
        return out as? Data
    }

    static func macKeychainSet(_ account: String, _ data: Data?) {
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.mhan.switchboard.door",
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(base as CFDictionary)
        guard let data else { return }
        var q = base
        q[kSecValueData as String] = data
        SecItemAdd(q as CFDictionary, nil)
    }
    #endif
}
