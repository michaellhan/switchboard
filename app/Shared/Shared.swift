import Foundation

// What the app shares with its extensions (the share sheet, the widgets, the Live Activity): where the daemon is,
// the token, and the last picture of what is running. It lives in the app group, which the app and each
// extension are entitled to. The app writes the address and token whenever they are set or changed.

struct SBCredentials: Codable, Equatable {
    var server = ""
    var token = ""
    var configured: Bool { URL(string: server)?.host != nil }
}

enum SBShared {
    /// An iPhone's group has to be registered with the developer account ("group."). A Mac's group named after
    /// the team needs no provisioning profile, so the Mac build signs as it always did.
    #if os(macOS)
    static let group = "964VY7RPK4.com.mhan.switchboard"
    #else
    static let group = "group.com.mhan.switchboard"
    #endif

    /// The group's defaults and its folder. (Variables so a test can point them somewhere of its own.)
    static var defaults = UserDefaults(suiteName: group)
    static var folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)

    /// The address and token again, as a file in the group's folder. The Mac app isn't sandboxed and its
    /// extensions are, and where an unsandboxed app's suite defaults land has changed between macOS versions:
    /// the file is read when the defaults hold nothing.
    private static var file: URL? { folder?.appendingPathComponent("credentials.json") }

    static var credentials: SBCredentials {
        get {
            if let server = defaults?.string(forKey: "server"), !server.isEmpty {
                return SBCredentials(server: server, token: defaults?.string(forKey: "token") ?? "")
            }
            if let file, let d = try? Data(contentsOf: file), let c = try? JSONDecoder().decode(SBCredentials.self, from: d) { return c }
            return SBCredentials()
        }
        set {
            defaults?.set(newValue.server, forKey: "server")
            defaults?.set(newValue.token, forKey: "token")
            guard let file else { return }
            if newValue.server.isEmpty {
                try? FileManager.default.removeItem(at: file)
            } else if let d = try? JSONEncoder().encode(newValue) {
                try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                try? d.write(to: file, options: [.atomic])
            }
        }
    }

    /// The last picture of the tasks: the app writes it as it polls, a widget after it has asked the daemon itself.
    static var snapshot: SBSnapshot? {
        get { defaults?.data(forKey: "snapshot").flatMap { try? JSONDecoder().decode(SBSnapshot.self, from: $0) } }
        set { defaults?.set(newValue.flatMap { try? JSONEncoder().encode($0) }, forKey: "snapshot") }
    }

    /// Tasks started from this device, newest last: from the app, or from the share sheet.
    static var mine: [Int] {
        get { defaults?.array(forKey: "mine") as? [Int] ?? [] }
        set { defaults?.set(Array(newValue.suffix(40)), forKey: "mine") }
    }

    static func started(_ task: Int) {
        var ids = mine.filter { $0 != task }
        ids.append(task)
        mine = ids
    }
}

// MARK: The picture a widget draws

struct SBTask: Codable, Identifiable, Hashable {
    let id: Int
    var title: String
    var status: String
    var vendor: String?
    var host: String?
    var repo = ""
    var createdAt: Double = 0
    var updatedAt: Double = 0

    var isLive: Bool { SBWords.live.contains(status) }
    var link: URL { SBLink.task(id) }
}

struct SBApproval: Codable, Identifiable, Hashable {
    let id: Int
    var task: Int
    var vendor: String
    var summary: String
}

/// One subscription's line: how much of its tightest window is used.
struct SBQuota: Codable, Identifiable, Hashable {
    let vendor: String
    var usedPct: Double?
    var state: String
    var id: String { vendor }
}

struct SBSnapshot: Codable, Hashable {
    /// When it was read, by this device's clock.
    var at: Double
    /// Tasks waiting for a worker or being worked on, newest first.
    var running: [SBTask]
    var approvals: [SBApproval]
    var quota: [SBQuota]
    /// Names of the extra model sources, by id.
    var names: [String: String] = [:]

    func who(_ t: SBTask) -> String {
        guard let v = t.vendor, !v.isEmpty else { return SBWords.status(t.status) }
        return SBWords.vendors[v] ?? names[v] ?? v
    }

    /// What changes when there is something new to draw.
    var signature: String {
        let r = running.map { "\($0.id):\($0.status):\($0.vendor ?? ""):\($0.title)" }.joined(separator: ",")
        let a = approvals.map { String($0.id) }.joined(separator: ",")
        let q = quota.map { "\($0.vendor):\($0.usedPct.map { String(Int($0.rounded())) } ?? "-"):\($0.state)" }.joined(separator: ",")
        return [r, a, q].joined(separator: "|")
    }
}

/// A Live Activity's state. The daemon's `liveactivity` pushes carry it as `content-state`, so its keys are
/// exactly these: status, title, step, startedAt, updatedAt. All but status may be left out.
struct SBActivityState: Codable, Hashable {
    /// The task's status as the daemon names it: queued, running, testing, … merged, failed.
    var status: String
    var title: String?
    /// What the agent is doing now, on one line.
    var step: String?
    /// Epoch seconds: when the work began, and when this state was written.
    var startedAt: Double?
    var updatedAt: Double?

    var isLive: Bool { SBWords.live.contains(status) }
}

/// The words the app uses, for the places that can't reach its own tables.
enum SBWords {
    static let vendors = ["claude": "Claude", "codex": "Codex", "agy": "Antigravity"]
    static let live: Set<String> = ["queued", "running", "testing", "reviewing", "merging", "deploying"]
    private static let statuses: [String: String] = [
        "queued": "Queued", "running": "Running", "testing": "Testing", "reviewing": "In review",
        "merging": "Merging", "deploying": "Deploying", "merged": "Merged", "deployed": "Deployed",
        "deploy_failed": "Deploy failed", "pr_open": "PR open", "done_local": "Done, not pushed",
        "no_changes": "No changes", "answered": "Answered", "held": "Held", "failed": "Failed", "cancelled": "Cancelled",
    ]
    private static let doing = [
        "queued": "Waiting for a free Mac", "running": "Working", "testing": "Running the tests",
        "reviewing": "Getting a second opinion", "merging": "Merging", "deploying": "Deploying",
    ]

    static func status(_ s: String) -> String { statuses[s] ?? s.replacingOccurrences(of: "_", with: " ").capitalized }
    /// What a live task is doing, when nothing more exact is known.
    static func doing(_ s: String) -> String { doing[s] ?? status(s) }

    /// "42s", "1m 24s", "2h 5m"
    static func took(_ seconds: Double) -> String {
        let s = max(0, Int(seconds.rounded()))
        if s < 60 { return "\(s)s" }
        if s < 3600 { return "\(s / 60)m \(String(format: "%02d", s % 60))s" }
        return "\(s / 3600)h \(s % 3600 / 60)m"
    }
}

/// Links the app opens: a widget, a Live Activity or the menu bar item points at one.
enum SBLink {
    static func task(_ id: Int) -> URL { URL(string: "switchboard://task/\(id)")! }
    static let open = URL(string: "switchboard://open")!
    static let compose = URL(string: "switchboard://new")!
    static let quota = URL(string: "switchboard://quota")!

    enum Target: Equatable { case task(Int), open, compose, quota }

    /// nil for a link that isn't one of these (a pairing link, say).
    static func target(_ url: URL) -> Target? {
        guard url.scheme == "switchboard" else { return nil }
        switch url.host {
        case "task":
            guard let id = Int(url.lastPathComponent), id > 0 else { return .open }
            return .task(id)
        case "open": return .open
        case "new": return .compose
        case "quota": return .quota
        default: return nil
        }
    }
}

// MARK: Talking to the daemon

struct SBError: LocalizedError, Equatable {
    let message: String
    var errorDescription: String? { message }

    #if os(macOS)
    static let notPaired = SBError(message: "Switchboard isn't set up on this Mac yet. Open Switchboard and add the server in Settings, then try again.")
    #else
    static let notPaired = SBError(message: "This device isn't paired with switchboard yet. Open Switchboard, pair it in Settings, then try again.")
    #endif
    static let tooBig = SBError(message: "That file is too big. The limit is 25 MB.")
}

/// The handful of calls an extension needs. The app's own Store does the rest.
struct SBClient {
    let credentials: SBCredentials
    var timeout: TimeInterval = 15

    static let maxUpload = 25 * 1024 * 1024
    static let maxFiles = 10

    /// The client for the paired server; throws when this device has none.
    static func paired(timeout: TimeInterval = 15) throws -> SBClient {
        let c = SBShared.credentials
        guard c.configured else { throw SBError.notPaired }
        return SBClient(credentials: c, timeout: timeout)
    }

    private func url(_ path: String) throws -> URL {
        let base = credentials.server.hasSuffix("/") ? String(credentials.server.dropLast()) : credentials.server
        guard let u = URL(string: base + path), u.host != nil else { throw SBError.notPaired }
        return u
    }

    /// Sends a request and returns the answer with its status; throws only when the server can't be reached.
    private func send(_ req: URLRequest, body: Data? = nil) async throws -> (Data, Int) {
        var req = req
        req.setValue(credentials.token, forHTTPHeaderField: "x-sb-token")
        do {
            let data: Data, resp: URLResponse
            if let body {
                (data, resp) = try await URLSession.shared.upload(for: req, from: body)
            } else {
                (data, resp) = try await URLSession.shared.data(for: req)
            }
            return (data, (resp as? HTTPURLResponse)?.statusCode ?? 0)
        } catch let e as URLError {
            if e.code == .cancelled { throw CancellationError() }
            throw SBError(message: "Can't reach switchboard (\(e.localizedDescription)) Is this device on Tailscale?")
        }
    }

    private func checked(_ data: Data, _ code: Int) throws -> Data {
        guard (200..<300).contains(code) else {
            if code == 401 { throw SBError(message: "The token was rejected. Check it in Switchboard's Settings.") }
            if code == 413 { throw SBError.tooBig }
            let said = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw SBError(message: said ?? "The server answered \(code).")
        }
        return data
    }

    private func get(_ path: String) async throws -> Data {
        let (data, code) = try await send(URLRequest(url: try url(path), timeoutInterval: timeout))
        return try checked(data, code)
    }

    /// POSTs JSON and returns the status code and the answer, whatever the code: the caller decides what a 404 means.
    func post(_ path: String, _ body: [String: Any]) async throws -> (code: Int, data: Data) {
        var req = URLRequest(url: try url(path), timeoutInterval: timeout)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, code) = try await send(req)
        return (code, data)
    }

    /// What is running, what needs an OK and how much of each plan is used.
    func snapshot() async throws -> SBSnapshot {
        async let tasks = get("/api/tasks?limit=60")
        async let state = get("/api/state")
        return try SBSnapshot(tasks: try await tasks, state: try await state, at: Date().timeIntervalSince1970)
    }

    /// Sends a file's bytes ahead of the task that names it. Returns the upload's id.
    func upload(_ data: Data, name: String, mime: String) async throws -> Int {
        guard data.count <= Self.maxUpload else { throw SBError.tooBig }
        var c = URLComponents()
        c.queryItems = [URLQueryItem(name: "name", value: name)]
        // URLComponents leaves "+" as it is, and a server reads that as a space.
        let query = (c.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
        var req = URLRequest(url: try url("/api/uploads?" + query), timeoutInterval: 180)
        req.httpMethod = "POST"
        req.setValue(mime.isEmpty ? "application/octet-stream" : mime, forHTTPHeaderField: "content-type")
        let (answer, code) = try await send(req, body: data)
        guard let id = SBClient.id(in: try checked(answer, code)) else { throw SBError(message: "The server didn't keep the file.") }
        return id
    }

    /// Queues a task and lets switchboard pick the project. Returns its id when the daemon says it.
    func createTask(prompt: String, attachments: [Int] = []) async throws -> Int? {
        var body: [String: Any] = ["repo": "auto", "prompt": prompt]
        if !attachments.isEmpty { body["attachments"] = attachments }
        let (code, data) = try await post("/api/tasks", body)
        return SBClient.id(in: try checked(data, code))
    }

    /// The id in an answer that is a task or an upload, or holds one under "task".
    private static func id(in data: Data) -> Int? {
        guard let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return ((j["task"] as? [String: Any] ?? j)["id"] as? NSNumber)?.intValue
    }
}

// MARK: The daemon's JSON, as far as a widget reads it

extension SBSnapshot {
    private struct Tasks: Decodable {
        struct Item: Decodable {
            let id: Int
            let title: String?
            let prompt: String?
            let status: String
            let vendor: String?
            let host: String?
            let repo: String?
            let createdAt: Double?
            let updatedAt: Double?
        }
        struct Ask: Decodable {
            let id: Int
            let task_id: Int
            let vendor: String?
            let summary: String?
        }
        let tasks: [Item]
        let approvals: [Ask]?
    }

    private struct State: Decodable {
        struct Window: Decodable { let usedPct: Double? }
        struct Vendor: Decodable {
            let state: String?
            let windows: [Window]?
        }
        struct Extra: Decodable { let name: String? }
        let vendors: [String: Vendor]?
        let extra: [String: Extra]?
    }

    /// From the answers of GET /api/tasks and GET /api/state.
    init(tasks: Data, state: Data, at: Double) throws {
        let t = try JSONDecoder().decode(Tasks.self, from: tasks)
        let s = try? JSONDecoder().decode(State.self, from: state)
        self.at = at
        running = t.tasks.filter { SBWords.live.contains($0.status) }.map {
            SBTask(id: $0.id, title: SBSnapshot.title(named: $0.title, prompt: $0.prompt ?? ""), status: $0.status, vendor: $0.vendor, host: $0.host,
                   repo: $0.repo ?? "", createdAt: $0.createdAt ?? 0, updatedAt: $0.updatedAt ?? 0)
        }
        approvals = (t.approvals ?? []).map { SBApproval(id: $0.id, task: $0.task_id, vendor: $0.vendor ?? "", summary: $0.summary ?? "") }
        quota = ["claude", "codex", "agy"].map { id in
            let v = s?.vendors?[id]
            return SBQuota(vendor: id, usedPct: v?.windows?.compactMap(\.usedPct).max(), state: v?.state ?? "unknown")
        }
        names = (s?.extra ?? [:]).compactMapValues(\.name)
    }

    /// The user's name for a task, or the first line of what was asked.
    static func title(named: String?, prompt: String) -> String {
        if let n = named?.trimmingCharacters(in: .whitespacesAndNewlines), !n.isEmpty { return n }
        let first = prompt.split(whereSeparator: \.isNewline).first.map(String.init) ?? prompt
        return String(first.prefix(160))
    }
}
