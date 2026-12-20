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

    // The task list as the sidebar shows it. `tasks` is always the newest page with nothing filtered (approvals,
    // projects and notifications read it); a search or the archived filter is answered into `found`.
    /// The search text the list is filtered by on the server; "" for none.
    @Published private(set) var query = ""
    /// Archived tasks are listed too.
    @Published private(set) var showArchived = false
    @Published private var found: TasksResp?
    /// Pages of older tasks fetched with "Load more", newest first.
    @Published private var older: [TaskItem] = []
    /// Whether the last older page said there is more; nil until one is loaded.
    @Published private var olderMore: Bool?
    @Published private(set) var loadingMore = false
    /// Prompts kept to use again (the composers' "/" menu).
    @Published private(set) var prompts: [SavedPrompt] = []
    /// Tasks read here, each with the count of reads so far at the time. A list asked for before a read may still say
    /// the task is unread; `markRead(in:since:)` corrects only those, so a later ending shows its dot again. Not
    /// timestamps: an ending can fall in the same second as the read.
    private var readSeq = 0
    private var readAt: [Int: Int] = [:]
    /// Approvals and questions answered here: their cards go at the tap, before the daemon has heard, and a list
    /// that was already on its way doesn't bring them back.
    private var goneApprovals: Set<Int> = []
    private var goneQuestions: Set<Int> = []
    /// The last new task the server never answered, and the id it was sent under (sendTask).
    private var unanswered: (what: Data, once: String)?
    /// What is picked and typed so far on a card with several questions, so each place that shows the card is at the
    /// same one; and on a card whose answer didn't get through, for when it comes back.
    @Published var unsent: [Int: UnsentAnswer] = [:]

    var configured: Bool { URL(string: server)?.host != nil }
    var pendingApprovals: Int { tasks?.approvals.count ?? 0 }
    var filtering: Bool { !query.isEmpty || showArchived }
    private var filterKey: String { "\(showArchived ? 1 : 0)|\(query)" }
    /// The first page of the list in its current filter; nil until it has loaded.
    private var page: TasksResp? { filtering ? found : tasks }
    var listLoaded: Bool { page != nil }
    /// The tasks the sidebar lists: the first page, then the older pages loaded so far.
    var listed: [TaskItem] {
        guard let first = page?.tasks else { return [] }
        let have = Set(first.map(\.id))
        return first + older.filter { !have.contains($0.id) }
    }
    var hasMore: Bool { olderMore ?? page?.more ?? false }

    init() {
        server = UserDefaults.standard.string(forKey: "server") ?? ""
        #if os(macOS)
        if let c = Self.clientFile() {
            server = c.url
            token = c.token
            fromThisMac = true
        } else {
            token = Keychain.get()
        }
        #else
        token = Keychain.get()
        #endif
        doorOpen = Door.saved?.server == server && !server.isEmpty
        if Door.removed { shutOut() }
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
        found = nil
        older = []
        olderMore = nil
        prompts = []
        Uploaded.shared.clear()
        Notifier.shared.reset()
        error = nil
        Door.removed = false
        if Door.saved?.server != self.server { Door.forget() }
        doorOpen = Door.saved != nil
        doorTried = .distantPast
        Task { await refresh() }
    }

    /// This device reaches the daemon from anywhere (Shared/Door.swift), so it doesn't need Tailscale.
    @Published private(set) var doorOpen = false
    private var doorTried = Date.distantPast

    private static var deviceName: String {
        #if os(iOS)
        UIDevice.current.name
        #else
        Host.current().localizedName ?? ProcessInfo.processInfo.hostName
        #endif
    }

    private static var devicePlatform: String {
        #if os(iOS)
        UIDevice.current.userInterfaceIdiom == .pad ? "ipados" : "ios"
        #else
        "macos"
        #endif
    }

    /// The daemon took this device off its list: it forgets the address, the token and what it knew about the tasks.
    private func shutOut() {
        save(server: "", token: "")
        SBShared.snapshot = nil
        error = "This device was removed from switchboard. Pair it again from Settings on another device."
    }

    /// After an answer: hand over this device's key when the daemon doesn't have it yet. That works over the tailnet only.
    private func openDoor() async {
        if let h = URL(string: server)?.host, h == "127.0.0.1" || h == "localhost" || h == "::1" { return }
        let due = !doorOpen || Door.state.stale || Door.saved?.presence == nil
        guard due, Date().timeIntervalSince(doorTried) > 600 || (Door.state.stale && Date().timeIntervalSince(doorTried) > 30) else { return }
        doorTried = Date()
        let c = SBCredentials(server: server, token: token)
        let opened = (try? await Door.enrol(c, name: Self.deviceName, platform: Self.devicePlatform)) ?? false
        guard c.server == server else { return }
        doorOpen = Door.saved != nil
        #if os(iOS)
        if opened { await PushCenter.shared.resend() }
        #endif
    }

    /// A new key in place of the old one, which the daemon then forgets. Returns what came of it.
    func renewDoor() async -> String {
        guard let old = Door.saved else { return "" }
        let c = SBCredentials(server: server, token: token)
        Door.saved = nil
        do {
            guard try await Door.enrol(c, name: Self.deviceName, platform: Self.devicePlatform) else { throw APIError(message: "The daemon didn't take it.") }
            #if os(iOS)
            await PushCenter.shared.resend() // under the new key, before the old one goes
            #endif
            _ = try? await SBNet.overTailnet("/api/gate/devices/\(old.id)/remove", method: "POST", body: Data("{}".utf8), type: "application/json", to: c)
            return "Done. The old key no longer works."
        } catch {
            Door.saved = old
            return error is URLError ? "Turn Tailscale on first, then try again." : error.localizedDescription
        }
    }

    /// switchboard://pair?url=…&token=… or switchboard://pair?url=…&code=… (one-time QR code).
    func pair(_ link: URL) {
        guard link.scheme == "switchboard",
              let items = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems,
              let url = items.first(where: { $0.name == "url" })?.value
        else { return }
        if let tok = items.first(where: { $0.name == "token" })?.value, !tok.isEmpty {
            save(server: url, token: tok)
            return
        }
        guard let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty else { return }
        Task { await redeemPairCode(server: url, code: code) }
    }

    private func redeemPairCode(server url: String, code: String) async {
        let base = url.hasSuffix("/") ? String(url.dropLast()) : url
        guard let endpoint = URL(string: "\(base)/api/devices/join/\(code)/redeem") else {
            error = "That pairing link is not valid."
            return
        }
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 15
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.httpBody = Data("{}".utf8)
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
            let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
            guard (200..<300).contains(status), let tok = json["token"] as? String else {
                error = (json["error"] as? String) ?? "That pairing code expired or was already used."
                return
            }
            save(server: (json["url"] as? String) ?? url, token: tok)
        } catch {
            self.error = "Couldn't pair: \(error.localizedDescription) Is this device on Tailscale?"
        }
    }

    // MARK: Devices

    func createJoin(kind: String, name: String? = nil, role: String? = nil) async throws -> JoinResp {
        var body: [String: Any] = ["kind": kind]
        if let name, !name.isEmpty { body["name"] = name }
        if let role, !role.isEmpty { body["role"] = role }
        let c = SBCredentials(server: server, token: token)
        let (data, code) = try await SBNet.overTailnet("/api/devices/join", method: "POST", body: try JSONSerialization.data(withJSONObject: body), type: "application/json", to: c)
        try check(data, code)
        return try JSONDecoder().decode(JoinResp.self, from: data)
    }

    func joinStatus(code: String) async throws -> JoinStatusResp {
        let c = SBCredentials(server: server, token: token)
        let (data, status) = try await SBNet.overTailnet("/api/devices/join/\(code)", method: "GET", to: c)
        try check(data, status)
        return try JSONDecoder().decode(JoinStatusResp.self, from: data)
    }

    func updateWorker(host: String, body: [String: Any]) async throws {
        _ = try await raw("/api/devices/worker/\(host)", method: "POST", body: body)
        await refresh()
    }

    func removeWorker(host: String) async throws {
        _ = try await raw("/api/devices/worker/\(host)/remove", method: "POST", body: [:])
        await refresh()
    }

    var pairLink: String? {
        guard configured, var c = URLComponents(string: "switchboard://pair") else { return nil }
        c.queryItems = [URLQueryItem(name: "url", value: server), URLQueryItem(name: "token", value: token)]
        return c.string
    }

    // MARK: Requests

    /// Sends a request, through the door or over the tailnet (Shared/Door.swift), and checks the answer.
    func call(_ path: String, method: String = "GET", body: Data? = nil, type: String? = nil, timeout: TimeInterval = 15, progress: (@Sendable (Double) -> Void)? = nil) async throws -> Data {
        guard configured else { throw APIError(message: "Set the server address in Settings.") }
        let (data, code) = try await SBNet.send(path, method: method, body: body, type: type, to: SBCredentials(server: server, token: token), timeout: timeout, progress: progress)
        try check(data, code)
        return data
    }

    /// Throws what the server said went wrong, for an answer that isn't a 2xx.
    private func check(_ data: Data, _ code: Int) throws {
        guard (200..<300).contains(code) else {
            if code == 401 { throw APIError(message: "The token was rejected. Check it in Settings.") }
            if code == 413 { throw APIError(message: "That file is too big. The limit is 25 MB.") }
            let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw APIError(message: msg ?? "The server answered \(code).")
        }
    }

    private func raw(_ path: String, method: String = "GET", body: [String: Any]? = nil, timeout: TimeInterval = 15) async throws -> Data {
        try await call(path, method: method, body: try body.map { try JSONSerialization.data(withJSONObject: $0) }, type: body == nil ? nil : "application/json", timeout: timeout)
    }

    func request<T: Decodable>(_ path: String, method: String = "GET", body: [String: Any]? = nil) async throws -> T {
        try JSONDecoder().decode(T.self, from: try await raw(path, method: method, body: body))
    }

    private static func encoded(_ items: [String: String]) -> String {
        var c = URLComponents()
        c.queryItems = items.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        // URLComponents leaves "+" as it is, and a server reads that as a space.
        return (c.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
    }

    private func listPath(before: Int? = nil) -> String {
        var items = ["limit": "60"]
        if !query.isEmpty { items["q"] = query }
        if showArchived { items["archived"] = "1" }
        if let before { items["before"] = String(before) }
        return "/api/tasks?" + Self.encoded(items)
    }

    func refresh() async {
        guard configured else { return }
        do {
            let key = filterKey, filtered = filtering, since = readSeq
            async let s: StateResp = request("/api/state")
            async let t: TasksResp = request("/api/tasks?limit=60")
            async let f: TasksResp? = filtered ? request(listPath()) : nil
            let (ns, nt, nf) = try await (s, t, f)
            state = ns
            Notifier.shared.watch(nt, state: ns)
            tasks = withoutGone(markRead(in: nt, since: since))
            // A filter that changed while this was on its way has its own request coming.
            if filtered, key == filterKey { found = nf.map { markRead(in: $0, since: since) } }
            readAt = readAt.filter { $0.value > since } // the daemon's answer covers the rest
            error = nil
            Task { await openDoor() }
        } catch is CancellationError {
        } catch let e as URLError where e.code == .cancelled {
        } catch let e as URLError {
            error = SBNet.unreachable(e)
        } catch {
            self.error = error.localizedDescription
            if Door.removed { shutOut() }
        }
    }

    /// Search the list on the server, and say whether archived tasks belong in it.
    func filter(query q: String, archived: Bool) async {
        let q = q.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q != query || archived != showArchived else { return }
        query = q
        showArchived = archived
        found = nil
        older = []
        olderMore = nil
        await refresh()
    }

    /// The next page of older tasks.
    func loadMore() async {
        guard !loadingMore, hasMore else { return }
        // Pinned tasks ride along on the first page whatever their age, so they don't mark where it ends.
        let all = listed
        guard let last = (all.filter { !$0.pinned }.map(\.id).min() ?? all.map(\.id).min()) else { return }
        let key = filterKey, since = readSeq
        loadingMore = true
        defer { loadingMore = false }
        do {
            let next: TasksResp = try await request(listPath(before: last))
            guard key == filterKey else { return }
            let have = Set(older.map(\.id))
            older += markRead(in: next, since: since).tasks.filter { !have.contains($0.id) }
            olderMore = next.more
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// `tools` is "auto" (the daemon reads the prompt), "none", or a list of connector names. Returns the new
    /// task's id when the daemon says it.
    @discardableResult
    func submit(repo: String, prompt: String, cls: String, vendor: String, model: String?, effort: String? = nil, uncensored: Bool = false, mode: String = "smart",
                tools: Any = "auto", attachments: [Int] = [], extra: [String: Any] = [:]) async throws -> Int? {
        var body: [String: Any] = ["repo": repo, "prompt": prompt, "mode": mode, "tools": tools]
        // Switches a feature adds to the composer, e.g. race or split.
        body.merge(extra) { old, _ in old }
        if !cls.isEmpty { body["class"] = cls }
        // The Uncensored switch on Auto: the daemon picks the model for the task's kind.
        if uncensored {
            body["uncensored"] = true
        } else {
            if !vendor.isEmpty { body["vendor"] = vendor }
            if let model { body["model"] = model }
        }
        if !attachments.isEmpty { body["attachments"] = attachments }
        if let effort { body["effort"] = effort }
        let made = Self.taskId(try await sendTask(body))
        if let made { Surfaces.shared.started(made) }
        await refresh()
        return made
    }

    /// Sends a new task, and sends it again when the connection broke before an answer came (the server restarting, a
    /// network change). The id in `once` tells the server it is the same request, so it never makes two tasks; a request
    /// nobody answered keeps its id, for when you press the button again.
    private func sendTask(_ body: [String: Any]) async throws -> Data {
        let what = try JSONSerialization.data(withJSONObject: body, options: .sortedKeys)
        let once = unanswered.flatMap { $0.what == what ? $0.once : nil } ?? UUID().uuidString
        unanswered = (what, once)
        let broken: Set<URLError.Code> = [.networkConnectionLost, .cannotConnectToHost]
        var waits = [1.0, 3, 6]
        while true {
            do {
                let data = try await raw("/api/tasks", method: "POST", body: body.merging(["once": once]) { $1 }, timeout: Self.thinking)
                unanswered = nil
                return data
            } catch let e as URLError {
                guard broken.contains(e.code), !waits.isEmpty else { throw e }
                try await Task.sleep(for: .seconds(waits.removeFirst()))
            } catch {
                unanswered = nil
                throw error
            }
        }
    }

    /// How long an answer may take that waits for a model to pick the project.
    private static let thinking: TimeInterval = 60

    /// The id of the task in an answer that is a task, or holds one under "task".
    private static func taskId(_ data: Data) -> Int? {
        guard let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        let task = j["task"] as? [String: Any] ?? j
        return (task["id"] as? NSNumber)?.intValue
    }

    /// Which project switchboard would put this prompt in (or a new one, or none). draft: it is still being typed.
    func guess(prompt: String, draft: Bool) async throws -> RepoGuess {
        try await request("/api/tasks/guess?" + Self.encoded(draft ? ["task": prompt, "draft": "1"] : ["task": prompt]))
    }

    // MARK: Dictation (Dictation.swift; the daemon's side is src/dictate.ts)

    private static let namesKey = "dictationNames"
    private var namesAt = Date.distantPast

    /// The names a recogniser should expect, fetched once in a while and kept for when the daemon can't be asked.
    func loadDictationNames() async {
        guard configured, Date().timeIntervalSince(namesAt) > 1800 else { return }
        struct Answer: Decodable { let names: [String] }
        guard let r: Answer = try? await request("/api/dictate/names") else { return }
        namesAt = Date()
        UserDefaults.standard.set(r.names, forKey: Self.namesKey)
    }

    var dictationHelp: DictationHelp {
        DictationHelp(names: UserDefaults.standard.stringArray(forKey: Self.namesKey) ?? []) { [weak self] text, other, before in
            struct Answer: Decodable { let text: String; let fixed: Bool }
            // Nobody waits long for it: without an answer the text stays as it was heard.
            guard let self, let data = try? await self.raw("/api/dictate", method: "POST", body: ["text": text, "other": other, "before": before], timeout: 5 + Double(text.count) / 300),
                  let r = try? JSONDecoder().decode(Answer.self, from: data), r.fixed else { return nil }
            return r.text
        }
    }

    func preview(prompt: String, cls: String) async throws -> Decision {
        try await request("/api/route?" + Self.encoded(["task": prompt, "class": cls]))
    }

    /// Whether auto mode stays auto for this request, or becomes bypass because it needs more than a sandbox gives.
    func mode(for prompt: String) async throws -> ModeGuess {
        try await request("/api/route?" + Self.encoded(["mode": "1", "task": prompt]))
    }

    func decide(_ approval: Int, allow: Bool) async {
        let was = tasks?.approvals
        goneApprovals.insert(approval)
        tasks = tasks.map(withoutGone)
        do {
            let _: Empty = try await request("/api/approvals/\(approval)/decide", method: "POST", body: ["decision": allow ? "allow" : "deny"])
            await refresh()
        } catch {
            goneApprovals.remove(approval)
            if let was { tasks?.approvals = was.filter { !goneApprovals.contains($0.id) } }
            await refresh()
            self.error = error.localizedDescription
        }
    }

    private func withoutGone(_ t: TasksResp) -> TasksResp {
        var t = t
        t.approvals.removeAll { goneApprovals.contains($0.id) }
        t.questions.removeAll { goneQuestions.contains($0.id) }
        return t
    }

    /// Takes a question's card away at once, and puts it back, with what was answered, if `send` fails.
    func clearing(question: Int, unsent kept: UnsentAnswer, _ send: () async throws -> Void) async {
        let was = tasks?.questions
        goneQuestions.insert(question)
        unsent[question] = nil
        tasks = tasks.map(withoutGone)
        do {
            try await send()
        } catch {
            var kept = kept
            kept.problem = error.localizedDescription
            unsent[question] = kept
            goneQuestions.remove(question)
            if let was { tasks?.questions = was.filter { !goneQuestions.contains($0.id) } }
        }
        // Answered somewhere else, or no longer waiting: this takes a card that came back away again.
        await refresh()
    }

    func act(_ task: Int, _ action: String) async {
        do {
            _ = try await raw("/api/tasks/\(task)/\(action)", method: "POST", body: [:])
        } catch { self.error = error.localizedDescription }
        await refresh()
    }

    /// Message a task's session. how: "queue" (after its current step, or a follow-up once it has finished), "now"
    /// (cuts off what it is doing) or "side" (answered apart from the task). `mode` switches its permission mode too.
    /// With files attached the text may be empty.
    @discardableResult func message(task: Int, text: String, how: String? = nil, mode: String? = nil, attachments: [Int] = []) async throws -> Int {
        var body: [String: Any] = ["text": text]
        if let how { body["how"] = how }
        if let mode { body["mode"] = mode }
        if !attachments.isEmpty { body["attachments"] = attachments }
        struct Reply: Decodable {
            struct Message: Decodable { let id: Int }
            let message: Message
        }
        let r: Reply = try await request("/api/tasks/\(task)/message", method: "POST", body: body)
        if how != "side" { Surfaces.shared.started(task) }
        await refresh()
        return r.message.id
    }

    /// Take back a message that hasn't reached the agent yet. False when the agent already has it.
    func unqueue(task: Int, message: Int) async throws -> Bool {
        let r: Done = try await request("/api/tasks/\(task)/unqueue", method: "POST", body: ["message": message])
        await refresh()
        return r.ok
    }

    /// Send a waiting message at once: it cuts off what the agent is doing, or starts a stopped task again with it.
    /// False when the agent already has it.
    func hurry(task: Int, message: Int) async throws -> Bool {
        let r: Done = try await request("/api/tasks/\(task)/hurry", method: "POST", body: ["message": message])
        await refresh()
        return r.ok
    }

    private struct Done: Decodable { let ok: Bool }

    /// Which uncensored model Auto uses: a default ("source/model", nil for the server's own) and one per kind.
    func setUncensored(default def: String?, byKind: [String: String]) async throws {
        var body: [String: Any] = ["byKind": byKind]
        if let def { body["default"] = def }
        let _: Empty = try await request("/api/settings/uncensored", method: "POST", body: body)
        await refresh()
    }

    func setMode(task: Int, mode: String) async throws {
        _ = try await raw("/api/tasks/\(task)/mode", method: "POST", body: ["mode": mode])
        await refresh()
    }

    func detail(_ task: Int, after: Int) async throws -> TaskDetail {
        // Read only when it is on a screen: a minimized or hidden window keeps polling, and that mustn't clear the dot.
        let looking = Self.onScreen
        let d: TaskDetail = try await request("/api/tasks/\(task)?after=\(after)\(looking ? "&seen=1" : "")")
        if looking { read(task) }
        Surfaces.shared.viewed(d)
        return d
    }

    /// Whether the app is where you can see it: in front on a phone; on a Mac, a window that isn't minimized and is
    /// at least partly showing.
    private static var onScreen: Bool {
        #if os(iOS)
        UIApplication.shared.applicationState == .active
        #else
        NSApp.windows.contains { MenuBar.ordinary($0) && $0.isVisible && !$0.isMiniaturized && $0.occlusionState.contains(.visible) }
        #endif
    }

    /// Finished since you last looked: lists show a blue dot.
    func isUnread(_ t: TaskItem) -> Bool { t.unread }

    /// The daemon was told it is read (detail with seen=1): the lists here say so too, at once, and a list that was
    /// already on its way can't bring the dot back.
    private func read(_ task: Int) {
        readSeq += 1
        readAt[task] = readSeq
        // Only a list that shows it unread changes: this runs on every poll of an open task.
        let has = { (list: [TaskItem]) in list.contains { $0.id == task && $0.unread } }
        let clear = { (list: inout [TaskItem]) in for i in list.indices where list[i].id == task { list[i].unread = false } }
        if var t = tasks, has(t.tasks) { clear(&t.tasks); tasks = t }
        if var f = found, has(f.tasks) { clear(&f.tasks); found = f }
        if has(older) { clear(&older) }
    }

    /// A list asked for when the count of reads was `since`: tasks read after that are read, whatever it says.
    private func markRead(in r: TasksResp, since: Int) -> TasksResp {
        var r = r
        for i in r.tasks.indices where r.tasks[i].unread && (readAt[r.tasks[i].id] ?? 0) > since { r.tasks[i].unread = false }
        return r
    }

    func refreshQuota() async {
        _ = try? await raw("/api/refresh", method: "POST", body: [:])
        await refresh()
    }

    // MARK: Renaming, pinning, archiving, deleting, running again

    /// An empty title goes back to the first line of the prompt.
    func rename(_ task: Int, to title: String) async throws {
        patch(try await raw("/api/tasks/\(task)/rename", method: "POST", body: ["title": title.trimmingCharacters(in: .whitespacesAndNewlines)]))
        await refresh()
    }

    func pin(_ task: Int, _ on: Bool) async throws {
        patch(try await raw("/api/tasks/\(task)/pin", method: "POST", body: ["on": on]))
        await refresh()
    }

    func archive(_ task: Int, _ on: Bool) async throws {
        patch(try await raw("/api/tasks/\(task)/archive", method: "POST", body: ["on": on]))
        await refresh()
    }

    /// An action answers with the task as it now is. The refresh brings the first page up to date; a task on
    /// an older page is brought up to date here.
    private func patch(_ data: Data) {
        guard let t = try? JSONDecoder().decode(TaskItem.self, from: data), let i = older.firstIndex(where: { $0.id == t.id }) else { return }
        if t.archived && !showArchived { older.remove(at: i) } else { older[i] = t }
    }

    /// Refused while the task is running.
    func delete(_ task: Int) async throws {
        _ = try await raw("/api/tasks/\(task)/delete", method: "POST", body: [:])
        older.removeAll { $0.id == task }
        Drafts.set("", for: Drafts.task(task))
        await refresh()
    }

    /// The same request again as a new task. Returns its id.
    func fork(_ task: Int) async throws -> Int? {
        let made = Self.taskId(try await raw("/api/tasks/\(task)/fork", method: "POST", body: [:]))
        if let made { Surfaces.shared.started(made) }
        await refresh()
        return made
    }

    // MARK: Changes and export

    func diff(_ task: Int) async throws -> DiffResp {
        try JSONDecoder().decode(DiffResp.self, from: try await raw("/api/tasks/\(task)/diff", timeout: 30))
    }

    /// The whole conversation as markdown.
    func export(_ task: Int) async throws -> String {
        String(decoding: try await raw("/api/tasks/\(task)/export", timeout: 30), as: UTF8.self)
    }

    // MARK: Saved prompts

    func loadPrompts() async {
        guard configured, let r: PromptsResp = try? await request("/api/prompts") else { return }
        if r.prompts != prompts { prompts = r.prompts }
    }

    /// Keeps a prompt under a name; one already under that name is replaced.
    func savePrompt(name: String, text: String) async throws {
        _ = try await raw("/api/prompts", method: "POST", body: ["name": name, "text": text])
        await loadPrompts()
    }

    func deletePrompt(_ id: Int) async throws {
        _ = try await raw("/api/prompts/\(id)/delete", method: "POST", body: [:])
        prompts.removeAll { $0.id == id }
        await loadPrompts()
    }

    // MARK: Files

    /// Paths in a project that match what was typed after "@".
    func files(repo: String, matching q: String) async throws -> [String] {
        let r: FilesResp = try await request("/api/files?" + Self.encoded(["repo": repo, "q": q]))
        return r.files
    }

    /// Send a file's bytes ahead of the prompt or message that names it. `progress` hears 0...1 as it goes.
    func upload(_ data: Data, name: String, mime: String, progress: @escaping @Sendable (Double) -> Void) async throws -> Attachment {
        let body = try await call("/api/uploads?" + Self.encoded(["name": name]), method: "POST", body: data, type: mime.isEmpty ? "application/octet-stream" : mime, timeout: 180, progress: progress)
        return try JSONDecoder().decode(Attachment.self, from: body)
    }

    /// An uploaded file's bytes. The request needs the token, so nothing can load it from a bare address.
    func bytes(upload id: Int) async throws -> Data {
        try await raw("/api/uploads/\(id)", timeout: 60)
    }
}
