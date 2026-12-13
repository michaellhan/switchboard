import Foundation
import Security
import SwiftUI

struct APIError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// The token lives in the keychain; the server address in UserDefaults.
enum Keychain {
    private static let base: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "com.mhan.switchboard",
        kSecAttrAccount as String: "token",
    ]

    static func get() -> String {
        var q = base
        q[kSecReturnData as String] = true
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return "" }
        return String(decoding: d, as: UTF8.self)
    }

    static func set(_ value: String) {
        SecItemDelete(base as CFDictionary)
        guard !value.isEmpty else { return }
        var q = base
        q[kSecValueData as String] = Data(value.utf8)
        SecItemAdd(q as CFDictionary, nil)
    }
}

@MainActor
final class Store: ObservableObject {
    @Published var server = ""
    @Published var token = ""
    @Published var state: StateResp?
    @Published var tasks: TasksResp?
    @Published var error: String?
    /// True when the address and token came from this Mac's ~/.switchboard/client.json.
    @Published var fromThisMac = false

    var configured: Bool { URL(string: server)?.host != nil }
    var pendingApprovals: Int { tasks?.approvals.count ?? 0 }

    init() {
        server = UserDefaults.standard.string(forKey: "server") ?? ""
        #if os(macOS)
        if let c = Self.clientFile() {
            server = c.url
            token = c.token
            fromThisMac = true
            return
        }
        #endif
        token = Keychain.get()
    }

    #if os(macOS)
    /// A Mac that runs a switchboard worker already has the daemon's address and token on disk.
    private static func clientFile() -> (url: String, token: String)? {
        let path = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".switchboard/client.json")
        guard let d = try? Data(contentsOf: path),
              let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let url = (j["url"] ?? j["server"] ?? j["daemon"] ?? j["base"]) as? String
        else { return nil }
        return (url, j["token"] as? String ?? "")
    }
    #endif

    func save(server: String, token: String) {
        self.server = server.trimmingCharacters(in: .whitespacesAndNewlines)
        self.token = token.trimmingCharacters(in: .whitespacesAndNewlines)
        fromThisMac = false
        UserDefaults.standard.set(self.server, forKey: "server")
        Keychain.set(self.token)
        state = nil
        tasks = nil
        Task { await refresh() }
    }

    /// switchboard://pair?url=…&token=… (the QR code another device shows in Settings).
    func pair(_ link: URL) {
        guard link.scheme == "switchboard",
              let items = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems,
              let url = items.first(where: { $0.name == "url" })?.value
        else { return }
        save(server: url, token: items.first(where: { $0.name == "token" })?.value ?? "")
    }

    var pairLink: String? {
        guard configured, var c = URLComponents(string: "switchboard://pair") else { return nil }
        c.queryItems = [URLQueryItem(name: "url", value: server), URLQueryItem(name: "token", value: token)]
        return c.string
    }

    // MARK: Requests

    func request<T: Decodable>(_ path: String, method: String = "GET", body: [String: Any]? = nil) async throws -> T {
        guard let url = URL(string: server.hasSuffix("/") ? String(server.dropLast()) + path : server + path) else {
            throw APIError(message: "Set the server address in Settings.")
        }
        var req = URLRequest(url: url, timeoutInterval: 15)
        req.httpMethod = method
        req.setValue(token, forHTTPHeaderField: "x-sb-token")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "content-type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, resp) = try await URLSession.shared.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            if code == 401 { throw APIError(message: "The token was rejected. Check it in Settings.") }
            let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw APIError(message: msg ?? "The server answered \(code).")
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    func refresh() async {
        guard configured else { return }
        do {
            async let s: StateResp = request("/api/state")
            async let t: TasksResp = request("/api/tasks")
            let (ns, nt) = try await (s, t)
            state = ns
            tasks = nt
            error = nil
        } catch is CancellationError {
        } catch let e as URLError where e.code == .cancelled {
        } catch let e as URLError {
            error = "Can't reach switchboard (\(e.localizedDescription)) Is this device on Tailscale?"
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// `tools` is "auto" (the daemon reads the prompt), "none", or a list of connector names.
    func submit(repo: String, prompt: String, cls: String, vendor: String, model: String?, uncensored: Bool = false, mode: String = "ask",
                tools: Any = "auto") async throws {
        var body: [String: Any] = ["repo": repo, "prompt": prompt, "mode": mode, "tools": tools]
        if !cls.isEmpty { body["class"] = cls }
        // The Uncensored switch on Auto: the daemon picks the model for the task's kind.
        if uncensored {
            body["uncensored"] = true
        } else {
            if !vendor.isEmpty { body["vendor"] = vendor }
            if let model { body["model"] = model }
        }
        let _: Empty = try await request("/api/tasks", method: "POST", body: body)
        await refresh()
    }

    /// Which project switchboard would put this prompt in (or a new one, or none).
    func guess(prompt: String) async throws -> RepoGuess {
        var c = URLComponents()
        c.queryItems = [URLQueryItem(name: "task", value: prompt)]
        return try await request("/api/tasks/guess?" + (c.percentEncodedQuery ?? ""))
    }

    func preview(prompt: String, cls: String) async throws -> Decision {
        var c = URLComponents()
        c.queryItems = [URLQueryItem(name: "task", value: prompt), URLQueryItem(name: "class", value: cls)]
        return try await request("/api/route?" + (c.percentEncodedQuery ?? ""))
    }

    func decide(_ approval: Int, allow: Bool) async {
        do {
            let _: Empty = try await request("/api/approvals/\(approval)/decide", method: "POST", body: ["decision": allow ? "allow" : "deny"])
        } catch { self.error = error.localizedDescription }
        await refresh()
    }

    func act(_ task: Int, _ action: String) async {
        do {
            let _: Empty = try await request("/api/tasks/\(task)/\(action)", method: "POST", body: [:])
        } catch { self.error = error.localizedDescription }
        await refresh()
    }

    /// Message a task's session. how: "queue" (after its turn, or a follow-up once it has finished), "now"
    /// (steers it as it works) or "side" (answered apart from the task). `mode` switches its permission mode too.
    func message(task: Int, text: String, how: String? = nil, mode: String? = nil) async throws {
        var body: [String: Any] = ["text": text]
        if let how { body["how"] = how }
        if let mode { body["mode"] = mode }
        let _: Empty = try await request("/api/tasks/\(task)/message", method: "POST", body: body)
        await refresh()
    }

    /// Take back a message that hasn't reached the agent yet.
    func unqueue(task: Int, message: Int) async throws {
        let _: Empty = try await request("/api/tasks/\(task)/unqueue", method: "POST", body: ["message": message])
        await refresh()
    }

    /// Which uncensored model Auto uses: a default ("source/model", nil for the server's own) and one per kind.
    func setUncensored(default def: String?, byKind: [String: String]) async throws {
        var body: [String: Any] = ["byKind": byKind]
        if let def { body["default"] = def }
        let _: Empty = try await request("/api/settings/uncensored", method: "POST", body: body)
        await refresh()
    }

    func setMode(task: Int, mode: String) async throws {
        let _: Empty = try await request("/api/tasks/\(task)/mode", method: "POST", body: ["mode": mode])
        await refresh()
    }

    func detail(_ task: Int, after: Int) async throws -> TaskDetail {
        try await request("/api/tasks/\(task)?after=\(after)")
    }

    func refreshQuota() async {
        let _: Empty? = try? await request("/api/refresh", method: "POST", body: [:])
        await refresh()
    }
}
