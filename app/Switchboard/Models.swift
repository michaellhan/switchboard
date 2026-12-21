import Foundation

// JSON shapes of the switchboard daemon's API (src/server.ts). Fields the app doesn't show are left out.

struct QuotaWindow: Codable, Identifiable {
    let key: String          // e.g. "claude.seven_day"
    let usedPct: Double?
    let resetsAt: Double?    // epoch seconds
    let state: String        // green | amber | red | surplus | unknown
    let why: String?
    let stale: Bool?
    var id: String { key }
    var label: String { (key.split(separator: ".").last.map(String.init) ?? key).replacingOccurrences(of: "_", with: " ") }
}

/// One login of a vendor (the CLI's own is "main"; more are added with "Add account" or bin/sb-account).
struct AccountVerdict: Codable, Identifiable {
    let account: String
    let state: String
    let windows: [QuotaWindow]
    var id: String { account }
}

struct VendorVerdict: Codable {
    let vendor: String
    let state: String        // the best account's
    let windows: [QuotaWindow]
    /// Every account, the one the next task goes to first (absent from an older daemon).
    var accounts: [AccountVerdict]? = nil
    /// The average use across the vendor's accounts (absent from an older daemon, null with no reading).
    var usedPct: Double? = nil
    /// What a meter shows: the average across accounts, or the best account's tightest window from an older daemon.
    var shownPct: Double? { usedPct ?? windows.compactMap(\.usedPct).max() }
}

struct Pick: Codable {
    let vendor: String
    let model: String
    let billing: String?
}

/// The daemon's pick of a project for a prompt: mode "repo", "new" (repo is the folder it will create) or "none".
struct RepoGuess: Codable {
    let mode: String
    let repo: String
    let sure: Bool
    let why: String
    /// What switchboard would ask about when not sure (empty from an older daemon).
    var choices: [String]? = nil
    /// The picker model's own confidence, when it was asked.
    var conf: Double? = nil
    /// More projects the change spans beside repo (a backend and its frontend): changed together in one task.
    var also: [String]? = nil
    var short: String { ([repo] + (also ?? [])).map { $0.split(separator: "/").last.map(String.init) ?? $0 }.joined(separator: " + ") }
    /// Every project it changes, in words: "shop/api and shop/web".
    var projects: String { ([repo] + (also ?? [])).joined(separator: " and ") }
    /// Not sure, so it asks which project before the task starts.
    var willAsk: Bool { !sure && (choices?.count ?? 0) > 1 }
}

struct Decision: Codable {
    let taskClass: String
    let pick: Pick?
    let reviewer: Pick?
    let reasons: [String]
    /// Connectors the prompt would turn on (only on a route preview).
    let tools: [String]
}

extension Decision {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        taskClass = try c.decode(String.self, forKey: .taskClass)
        pick = try c.decodeIfPresent(Pick.self, forKey: .pick)
        reviewer = try c.decodeIfPresent(Pick.self, forKey: .reviewer)
        reasons = try c.decode([String].self, forKey: .reasons)
        tools = try c.decodeIfPresent([String].self, forKey: .tools) ?? []
    }
}

struct ExtraSource: Codable {
    let name: String
    let models: [String]
    let hosts: [String]
    let top: [String]
    let cap: Double?
    let spent: Double

    /// The picker's order: the featured models first, then the rest by name.
    var ordered: [String] {
        let first = top.filter { models.contains($0) }
        return first + models.filter { !first.contains($0) }.sorted()
    }
}

struct ModelOpt: Codable, Hashable {
    let vendor: String
    let model: String
    var key: String { "\(vendor)/\(model)" }
}

/// The composer's Uncensored switch: abliterated models a worker offers now, and the server's default.
struct UncensoredModels: Codable {
    let fallback: ModelOpt?
    let options: [ModelOpt]
    /// Your choices in Settings: the default ("source/model", nil for the server's own), and a model for some kinds.
    let chosen: String?
    let byKind: [String: String]?
    let kinds: [String]?
    enum CodingKeys: String, CodingKey { case fallback = "default", options, chosen, byKind, kinds }

    /// The model the switch's Auto choice runs a task of this kind on.
    func pick(for cls: String) -> ModelOpt? {
        if let k = byKind?[cls], let o = options.first(where: { $0.key == k }) { return o }
        return fallback
    }
}

struct StateResp: Codable {
    let now: Double
    let vendors: [String: VendorVerdict]
    let routes: [String: Decision]
    let modelWarnings: [String]?
    let extra: [String: ExtraSource]?
    let uncensored: UncensoredModels?
    /// vendor → account → the Macs signed in to it (absent from an older daemon).
    var accountHosts: [String: [String: [String]]]? = nil
}

/// Stands in for JSON the app only counts.
struct Ignored: Codable {
    init(from decoder: Decoder) throws {}
    func encode(to encoder: Encoder) throws {}
}

struct WorkerLimits: Codable, Equatable {
    let maxRunning: Int?
    let maxLoad: Double?
    let minFreeMem: Int?
}

struct Worker: Codable, Identifiable {
    let host: String
    let seenAt: Double
    let vendors: [String]?
    let running: [Ignored]?
    let load: Double?
    let maxRunning: Int?
    let freeMemPct: Double?
    let platform: String?
    let arch: String?
    let role: String?
    let roleOverride: String?
    let label: String?
    let aliases: [String]?
    let paused: Bool?
    let home: Bool?
    let alwaysOn: Bool?
    let limits: WorkerLimits?
    var id: String { host }

    var displayName: String {
        if let label, !label.isEmpty { return label }
        return host
    }
}

struct JoinResp: Decodable {
    let code: String
    let kind: String
    let url: String
    let expiresAt: Double
    let unixCommand: String?
    let winCommand: String?
    let webUrl: String?
    let appUrl: String?
}

struct JoinStatusResp: Decodable {
    let code: String
    let kind: String
    let redeemed: Bool
    let connected: Bool
    let expired: Bool
    let host: String?
    let role: String?
}

/// A file sent along with a prompt or a message: uploaded first, then named by its id.
struct Attachment: Decodable, Identifiable, Hashable {
    let id: Int
    let name: String
    let mime: String
    let size: Int

    enum CodingKeys: String, CodingKey { case id, name, mime, size }

    init(id: Int, name: String, mime: String, size: Int) {
        self.id = id
        self.name = name
        self.mime = mime
        self.size = size
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? "file"
        mime = (try? c.decodeIfPresent(String.self, forKey: .mime)) ?? "application/octet-stream"
        size = Int((try? c.decodeIfPresent(Double.self, forKey: .size)) ?? 0)
    }

    var isImage: Bool { mime.hasPrefix("image/") && mime != "image/svg+xml" }
    /// "340 KB", "1.2 MB"
    var sizeText: String { ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file) }
}

/// What a task's runs added up to.
struct Usage: Decodable, Hashable {
    let secs: Double
    let tokensIn: Double
    let tokensOut: Double
    let usd: Double

    enum CodingKeys: String, CodingKey { case secs, tokensIn, tokensOut, usd }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func n(_ k: CodingKeys) -> Double { (try? c.decodeIfPresent(Double.self, forKey: k)) ?? 0 }
        secs = n(.secs)
        tokensIn = n(.tokensIn)
        tokensOut = n(.tokensOut)
        usd = n(.usd)
    }

    /// "12m · 48k tokens · $0.12", leaving out what is zero.
    var bits: [String] {
        var out: [String] = []
        if secs >= 1 { out.append(When.short(secs)) }
        let tokens = tokensIn + tokensOut
        if tokens >= 1 { out.append(Usage.count(tokens) + " tokens") }
        if usd > 0 { out.append(usd < 0.01 ? "<$0.01" : "$" + String(format: "%.2f", usd)) }
        return out
    }

    /// 950, 48k, 1.2M
    static func count(_ n: Double) -> String {
        if n < 1000 { return String(Int(n)) }
        if n < 10_000 { return String(format: "%.1fk", n / 1000).replacingOccurrences(of: ".0k", with: "k") }
        if n < 1_000_000 { return "\(Int((n / 1000).rounded()))k" }
        return String(format: "%.1fM", n / 1_000_000).replacingOccurrences(of: ".0M", with: "M")
    }
}

/// The size of the change a task made.
struct DiffStat: Decodable, Hashable {
    let files: Int
    let adds: Int
    let dels: Int

    enum CodingKeys: String, CodingKey { case files, adds, dels }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func n(_ k: CodingKeys) -> Int { Int((try? c.decodeIfPresent(Double.self, forKey: k)) ?? 0) }
        files = n(.files)
        adds = n(.adds)
        dels = n(.dels)
    }
}

/// A switch the daemon sends as true/false; 1/0 is read the same way.
private func flag<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> Bool {
    if let b = try? c.decodeIfPresent(Bool.self, forKey: key) { return b }
    if let n = try? c.decodeIfPresent(Double.self, forKey: key) { return n != 0 }
    return false
}

struct TaskItem: Decodable, Identifiable, Hashable {
    let id: Int
    let createdAt: Double
    let updatedAt: Double
    let repo: String
    let prompt: String
    let taskClass: String
    let vendorPin: String?
    let modelPin: String?
    /// The login you chose for its agent; nil leaves that to the quota.
    let accountPin: String?
    /// Agent and login IDs that can use the unfinished worktree, when a session is tied to its host.
    let workHostAgents: [String]?
    let status: String
    let host: String?
    let hostPin: String?
    let vendor: String?
    let model: String?
    let branch: String?
    let result: String?
    let url: String?
    /// Older daemons leave these out: see `mode` and `tools`.
    private let sentMode: String?
    private let sentTools: [String]?
    let sideSession: String?
    /// The name the user gave it, if any: see `title`.
    let named: String?
    /// The name Switchboard made for it, kept fresh as messages arrive; the user's own name wins.
    let autoTitle: String?
    let pinned: Bool
    let archived: Bool
    /// It finished (or stopped and needs you) since you last opened it; the daemon clears it when you do.
    /// Set to false here when it is read, so the dot goes before the list is fetched again.
    var unread: Bool
    /// The files sent with the first prompt.
    let attachments: [Attachment]
    let usage: Usage?
    let diffStat: DiffStat?
    /// How hard it thinks (low | medium | high | max); nil for the vendor's own default.
    let effort: String?
    /// A step of a race or a split: the task it belongs to. `group` is race or split on a task that stands for several.
    let parent: Int?
    let group: String?
    /// folder: repo is a whole topic folder, read and not changed; ask: waiting for the user to say which project.
    let repoMode: String?
    /// More projects the same change spans (a backend and its frontend), each changed and merged with repo.
    let also: [String]
    /// Where it works, in words.
    var place: String {
        switch repoMode {
        case "ask": return "which project?"
        case "folder": return "all of \(repo)"
        default: return repo.isEmpty ? "no repo" : ([repo] + also).joined(separator: " + ")
        }
    }
    /// The same, each project by its last name: "shop-api + shop-web".
    var shortPlace: String {
        repoMode == "ask" || repoMode == "folder" || repo.isEmpty ? place
            : ([repo] + also).map { $0.split(separator: "/").last.map(String.init) ?? $0 }.joined(separator: " + ")
    }

    enum CodingKeys: String, CodingKey {
        case repoMode, also
        case id, createdAt, updatedAt, repo, prompt, taskClass, vendorPin, modelPin, accountPin, workHostAgents, status, host, hostPin, vendor, model, branch, result, url
        case sentMode = "mode", sentTools = "tools", sideSession, modeAuto
        case named = "title", autoTitle, pinned, archived, unread, attachments, usage, diffStat, effort, parent, group
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        createdAt = try c.decode(Double.self, forKey: .createdAt)
        updatedAt = try c.decode(Double.self, forKey: .updatedAt)
        repo = try c.decode(String.self, forKey: .repo)
        repoMode = try c.decodeIfPresent(String.self, forKey: .repoMode)
        also = (try? c.decodeIfPresent([String].self, forKey: .also)) ?? []
        prompt = try c.decode(String.self, forKey: .prompt)
        taskClass = try c.decode(String.self, forKey: .taskClass)
        vendorPin = try c.decodeIfPresent(String.self, forKey: .vendorPin)
        modelPin = try c.decodeIfPresent(String.self, forKey: .modelPin)
        accountPin = (try? c.decodeIfPresent(String.self, forKey: .accountPin)) ?? nil
        workHostAgents = try c.decodeIfPresent([String].self, forKey: .workHostAgents)
        status = try c.decode(String.self, forKey: .status)
        host = try c.decodeIfPresent(String.self, forKey: .host)
        hostPin = try c.decodeIfPresent(String.self, forKey: .hostPin)
        vendor = try c.decodeIfPresent(String.self, forKey: .vendor)
        model = try c.decodeIfPresent(String.self, forKey: .model)
        branch = try c.decodeIfPresent(String.self, forKey: .branch)
        result = try c.decodeIfPresent(String.self, forKey: .result)
        url = try c.decodeIfPresent(String.self, forKey: .url)
        sentMode = try c.decodeIfPresent(String.self, forKey: .sentMode)
        sentTools = try c.decodeIfPresent([String].self, forKey: .sentTools)
        sideSession = try c.decodeIfPresent(String.self, forKey: .sideSession)
        // Newer daemons add these. One of them in a shape the app doesn't know must not hide the task.
        // The daemon sends the automatic name as the title too, for apps from before autoTitle. Only a name that
        // differs is the user's own, so Rename opens empty for an automatic name and saving it unchanged pins nothing.
        let auto = (try? c.decodeIfPresent(String.self, forKey: .autoTitle)) ?? nil
        let sent = (try? c.decodeIfPresent(String.self, forKey: .named)) ?? nil
        autoTitle = auto
        named = sent == auto ? nil : sent
        pinned = flag(c, .pinned)
        archived = flag(c, .archived)
        unread = flag(c, .unread)
        modeAuto = flag(c, .modeAuto)
        attachments = (try? c.decodeIfPresent([Attachment].self, forKey: .attachments)) ?? []
        usage = (try? c.decodeIfPresent(Usage.self, forKey: .usage)) ?? nil
        diffStat = (try? c.decodeIfPresent(DiffStat.self, forKey: .diffStat)) ?? nil
        effort = (try? c.decodeIfPresent(String.self, forKey: .effort)) ?? nil
        parent = ((try? c.decodeIfPresent(Double.self, forKey: .parent)) ?? nil).map { Int($0) }
        group = (try? c.decodeIfPresent(String.self, forKey: .group)) ?? nil
    }

    /// How much it may do without asking: ask | auto | bypass | plan.
    var mode: String { sentMode ?? "ask" }
    /// Switchboard picked the mode from the request, nobody by hand.
    let modeAuto: Bool
    /// The connectors it may use, e.g. "Gmail", "Google Calendar".
    var tools: [String] { sentTools ?? [] }
    /// A plan-only task that has answered: its result is a plan waiting for a go-ahead.
    var planned: Bool { mode == "plan" && status == "answered" }
    /// The user's name for it, or the first line of what was asked.
    var title: String {
        if let n = named?.trimmingCharacters(in: .whitespacesAndNewlines), !n.isEmpty { return n }
        if let n = autoTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !n.isEmpty { return n }
        return prompt.split(separator: "\n").first.map(String.init) ?? prompt
    }
    /// The statuses of a task that is waiting for a worker or being worked on.
    static let live: Set<String> = ["queued", "running", "testing", "reviewing", "merging", "deploying"]
    var isLive: Bool { Self.live.contains(status) }
    var canRetry: Bool { ["held", "failed", "cancelled", "no_changes"].contains(status) }
}

struct Approval: Codable, Identifiable, Hashable {
    let id: Int
    let task_id: Int
    let vendor: String
    let summary: String
    let detail: String?
}

struct TasksResp: Decodable {
    var tasks: [TaskItem]
    let workers: [Worker]
    var approvals: [Approval]
    /// Questions agents are waiting on (Control.swift); older daemons send none.
    var questions: [AgentQuestion]
    let repos: [String]
    /// Connectors a Claude worker has signed in (Gmail, Google Calendar, Google Drive…).
    let connectors: [String]
    let now: Double
    /// There are older tasks than these: ask again with `before`.
    let more: Bool

    enum CodingKeys: String, CodingKey { case tasks, workers, approvals, questions, repos, connectors, now, more }
}

extension TasksResp {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tasks = try c.decode([TaskItem].self, forKey: .tasks)
        workers = try c.decode([Worker].self, forKey: .workers)
        approvals = try c.decode([Approval].self, forKey: .approvals)
        questions = (try? c.decodeIfPresent([AgentQuestion].self, forKey: .questions)) ?? []
        repos = try c.decode([String].self, forKey: .repos)
        connectors = try c.decodeIfPresent([String].self, forKey: .connectors) ?? []
        now = try c.decode(Double.self, forKey: .now)
        more = (try? c.decodeIfPresent(Bool.self, forKey: .more)) ?? false
    }
}

struct TaskEvent: Decodable, Identifiable {
    let id: Int
    let at: Double
    let kind: String
    let text: String
    /// Files sent with a message (on `user` events), or pictures the agent shows (on `picture` events).
    let attachments: [Attachment]
    /// How long the model reasoned (on `thinking` events).
    let secs: Double

    enum CodingKeys: String, CodingKey { case id, at, kind, text, attachments, secs }

    /// The message being written right now, as the log's last line (Follow.swift).
    init(growing text: String, at: Double) {
        id = Int.max
        self.at = at
        kind = "text"
        self.text = text
        attachments = []
        secs = 0
    }
    var growing: Bool { id == Int.max }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        at = try c.decode(Double.self, forKey: .at)
        kind = try c.decode(String.self, forKey: .kind)
        text = try c.decode(String.self, forKey: .text)
        attachments = (try? c.decodeIfPresent([Attachment].self, forKey: .attachments)) ?? []
        secs = (try? c.decodeIfPresent(Double.self, forKey: .secs)) ?? 0
    }
}

/// A message the user sent to a task's session: queued for the end of its turn, sent now, or a side question.
struct SessionMessage: Decodable, Identifiable, Hashable {
    let id: Int
    let taskId: Int
    let at: Double
    let kind: String      // queue | now | side
    let text: String
    let state: String     // pending | sent | done | dropped
    let answer: String?
    let answeredAt: Double?
    let attachments: [Attachment]
    /// A Mac has it, but it isn't in the conversation yet.
    let delivering: Bool

    /// The words the user typed: the daemon fills in "See the attached." for files sent on their own.
    var written: String { !attachments.isEmpty && text == "See the attached." ? "" : text }

    enum CodingKeys: String, CodingKey { case id, taskId, at, kind, text, state, answer, answeredAt, attachments, delivering }

    /// One on its way to the daemon: its id is below zero, which no real one is.
    init(sending id: Int, task: Int, kind: String, text: String, attachments: [Attachment]) {
        self.id = id
        taskId = task
        at = Date().timeIntervalSince1970
        self.kind = kind
        self.text = text
        state = "pending"
        answer = nil
        answeredAt = nil
        self.attachments = attachments
        delivering = false
    }

    var leaving: Bool { id < 0 }

    /// Where it is while the agent doesn't have it, in a few words.
    func place(in t: TaskItem) -> String {
        if leaving { return "Sending…" }
        if delivering { return "Handing it over…" }
        if t.status == "running" { return kind == "now" ? "Sending now…" : t.vendor == "agy" ? "Queued for the end of this turn" : "Queued for after this step" }
        if t.status == "queued" { return "Queued for when it starts" }
        return t.isLive ? "Queued for when it finishes" : "Not sent: the task stopped"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        taskId = try c.decode(Int.self, forKey: .taskId)
        at = try c.decode(Double.self, forKey: .at)
        kind = try c.decode(String.self, forKey: .kind)
        text = try c.decode(String.self, forKey: .text)
        state = try c.decode(String.self, forKey: .state)
        answer = try c.decodeIfPresent(String.self, forKey: .answer)
        answeredAt = try c.decodeIfPresent(Double.self, forKey: .answeredAt)
        attachments = (try? c.decodeIfPresent([Attachment].self, forKey: .attachments)) ?? []
        delivering = (try? c.decodeIfPresent(Bool.self, forKey: .delivering)) ?? false
    }
}

/// One line of the agent's own checklist.
struct Todo: Decodable, Hashable {
    let text: String
    let status: String    // pending | in_progress | completed

    enum CodingKeys: String, CodingKey { case text, status }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "pending"
    }

    var done: Bool { status == "completed" }
    var doing: Bool { status == "in_progress" }
}

struct TaskDetail: Decodable {
    let task: TaskItem
    let events: [TaskEvent]
    let messages: [SessionMessage]
    /// The agent's current checklist; empty when it keeps none.
    let todos: [Todo]

    enum CodingKeys: String, CodingKey { case task, events, messages, todos }
}

/// A task's change: its files, and the unified diff as git writes it.
struct DiffResp: Decodable {
    struct File: Decodable, Hashable {
        let path: String
        let adds: Int
        let dels: Int
        let status: String    // modified | added | deleted | renamed

        enum CodingKeys: String, CodingKey { case path, adds, dels, status }

        init(path: String, adds: Int, dels: Int, status: String) {
            self.path = path
            self.adds = adds
            self.dels = dels
            self.status = status
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            path = (try? c.decodeIfPresent(String.self, forKey: .path)) ?? ""
            adds = Int((try? c.decodeIfPresent(Double.self, forKey: .adds)) ?? 0)
            dels = Int((try? c.decodeIfPresent(Double.self, forKey: .dels)) ?? 0)
            status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "modified"
        }
    }

    let stat: DiffStat?
    let files: [File]
    let text: String
    let truncated: Bool
    let at: Double

    enum CodingKeys: String, CodingKey { case stat, files, text, truncated, at }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        stat = (try? c.decodeIfPresent(DiffStat.self, forKey: .stat)) ?? nil
        files = (try? c.decodeIfPresent([File].self, forKey: .files)) ?? []
        text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
        truncated = (try? c.decodeIfPresent(Bool.self, forKey: .truncated)) ?? false
        at = (try? c.decodeIfPresent(Double.self, forKey: .at)) ?? 0
    }
}

/// A prompt kept to use again, under a short name.
struct SavedPrompt: Decodable, Identifiable, Hashable {
    let id: Int
    let name: String
    let text: String
}

struct PromptsResp: Decodable {
    let prompts: [SavedPrompt]
}

struct FilesResp: Decodable {
    let files: [String]
}

extension TaskDetail {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        task = try c.decode(TaskItem.self, forKey: .task)
        events = try c.decode([TaskEvent].self, forKey: .events)
        messages = try c.decodeIfPresent([SessionMessage].self, forKey: .messages) ?? []
        todos = (try? c.decodeIfPresent([Todo].self, forKey: .todos)) ?? []
    }
}

struct Empty: Codable {}

/// Permission modes, and the connectors a task may use. Same words as the web dashboard.
enum Modes {
    /// The modes a task has.
    static let all = ["auto", "ask", "bypass", "plan"]
    /// The ones a new request can ask for. "smart", the default, is auto mode that the daemon turns into bypass when the
    /// request needs more than a sandbox gives (src/mode.ts).
    static let asked = ["smart", "auto", "ask", "bypass", "plan"]
    static func askedLabel(_ mode: String) -> String {
        mode == "smart" ? "Auto mode" : mode == "auto" ? "Auto, always sandboxed" : label[mode] ?? mode
    }
    /// A saved or sent choice, or the default when there is none this app knows.
    static func asked(_ mode: String?) -> String { mode.flatMap { asked.contains($0) ? $0 : nil } ?? "smart" }
    static let label = ["ask": "Ask first", "auto": "Auto mode", "bypass": "Bypass permissions", "plan": "Plan only"]
    static let name = ["ask": "ask first", "auto": "auto mode", "bypass": "bypass permissions", "plan": "plan only"]
    static let note = [
        "auto": "Always sandboxed: the agent's own reviewer decides what is safe to run, whatever the request needs.",
        "bypass": "Bypass permissions: no sandbox and no questions. It can change anything on the Mac that runs it.",
        "plan": "Plan only: it reads, changes nothing, and ends with a plan. Say go ahead to run it.",
    ]
    static let icon = ["ask": "hand.raised", "smart": "bolt", "auto": "bolt", "bypass": "exclamationmark.shield", "plan": "list.bullet.clipboard"]
}

/// What auto mode comes to for a request: auto, or bypass and why ("it installs software").
struct ModeGuess: Decodable, Equatable {
    let mode: String
    let why: String?
}

enum Connectors {
    static let drive = ["Google Drive", "Google Docs", "Google Sheets", "Google Slides"]
    /// "Google Calendar" reads as "Calendar".
    static func short(_ name: String) -> String { name.hasPrefix("Google ") ? String(name.dropFirst(7)) : name }
}

enum Names {
    static let vendors = ["claude": "Claude", "codex": "Codex", "agy": "Antigravity", "switchboard": "Switchboard"]

    static func vendor(_ id: String, _ state: StateResp?) -> String {
        vendors[id] ?? state?.extra?[id]?.name ?? id
    }

    static let status: [String: String] = [
        "queued": "Queued", "running": "Running", "testing": "Testing", "reviewing": "In review",
        "merging": "Merging", "deploying": "Deploying", "merged": "Merged", "deployed": "Deployed",
        "deploy_failed": "Deploy failed", "pr_open": "PR open", "not_merged": "Not merged", "done_local": "Done, not pushed",
        "no_changes": "No changes", "answered": "Answered", "held": "Held", "failed": "Failed", "cancelled": "Cancelled",
    ]
}

enum When {
    /// "3m ago", "2h ago", "5d ago"
    static func ago(_ t: Double, now: Double) -> String {
        let s = max(0, now - t)
        if s < 60 { return "just now" }
        if s < 3600 { return "\(Int(s / 60))m ago" }
        if s < 86400 { return "\(Int(s / 3600))h ago" }
        return "\(Int(s / 86400))d ago"
    }

    /// "now", "12m", "3h", "5d", "8w": a list's right-hand column, where "ago" goes without saying.
    static func short(_ t: Double, now: Double) -> String {
        let s = max(0, now - t)
        if s < 60 { return "now" }
        if s < 3600 { return "\(Int(s / 60))m" }
        if s < 86400 { return "\(Int(s / 3600))h" }
        if s < 86400 * 14 { return "\(Int(s / 86400))d" }
        return "\(Int(s / (86400 * 7)))w"
    }

    /// "in 45m", "in 3h 10m", "in 2d 4h"
    static func until(_ t: Double, now: Double) -> String {
        let s = t - now
        if s <= 0 { return "now" }
        let m = Int(s / 60)
        if m < 60 { return "in \(max(1, m))m" }
        if m < 1440 { return "in \(m / 60)h \(m % 60)m" }
        return "in \(m / 1440)d \((m % 1440) / 60)h"
    }

    /// How long something took or has been going: "42s", "1m 24s", "2h 5m"
    static func took(_ seconds: Double) -> String {
        let s = max(0, Int(seconds.rounded()))
        if s < 60 { return "\(s)s" }
        if s < 3600 { return "\(s / 60)m \(String(format: "%02d", s % 60))s" }
        return "\(s / 3600)h \(s % 3600 / 60)m"
    }

    /// A total at a glance: "42s", "12m", "2h 5m"
    static func short(_ seconds: Double) -> String {
        let s = max(0, Int(seconds.rounded()))
        if s < 60 { return "\(s)s" }
        if s < 3600 { return "\(s / 60)m" }
        return s % 3600 < 60 ? "\(s / 3600)h" : "\(s / 3600)h \(s % 3600 / 60)m"
    }

    /// "3:07 PM"
    static func clock(_ t: Double) -> String {
        Date(timeIntervalSince1970: t).formatted(date: .omitted, time: .shortened)
    }
}
