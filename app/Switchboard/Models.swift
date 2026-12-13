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

struct VendorVerdict: Codable {
    let vendor: String
    let state: String
    let windows: [QuotaWindow]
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
    var prompt: String? = nil
    var short: String { repo.split(separator: "/").last.map(String.init) ?? repo }
    enum CodingKeys: String, CodingKey { case mode, repo, sure, why }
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
}

/// Stands in for JSON the app only counts.
struct Ignored: Codable {
    init(from decoder: Decoder) throws {}
    func encode(to encoder: Encoder) throws {}
}

struct Worker: Codable, Identifiable {
    let host: String
    let seenAt: Double
    let vendors: [String]?
    let running: [Ignored]?
    let load: Double?
    let maxRunning: Int?
    var id: String { host }
}

struct TaskItem: Codable, Identifiable, Hashable {
    let id: Int
    let createdAt: Double
    let updatedAt: Double
    let repo: String
    let prompt: String
    let taskClass: String
    let vendorPin: String?
    let modelPin: String?
    let status: String
    let host: String?
    let vendor: String?
    let model: String?
    let branch: String?
    let result: String?
    let url: String?
    /// Older daemons leave these out: see `mode` and `tools`.
    private let sentMode: String?
    private let sentTools: [String]?
    let sideSession: String?

    enum CodingKeys: String, CodingKey {
        case id, createdAt, updatedAt, repo, prompt, taskClass, vendorPin, modelPin, status, host, vendor, model, branch, result, url
        case sentMode = "mode", sentTools = "tools", sideSession
    }

    /// How much it may do without asking: ask | auto | bypass | plan.
    var mode: String { sentMode ?? "ask" }
    /// The connectors it may use, e.g. "Gmail", "Google Calendar".
    var tools: [String] { sentTools ?? [] }
    /// A plan-only task that has answered: its result is a plan waiting for a go-ahead.
    var planned: Bool { mode == "plan" && status == "answered" }
    var title: String { prompt.split(separator: "\n").first.map(String.init) ?? prompt }
    var isLive: Bool { ["queued", "running", "testing", "reviewing", "merging", "deploying"].contains(status) }
    var canRetry: Bool { ["held", "failed", "cancelled", "no_changes"].contains(status) }
}

struct Approval: Codable, Identifiable, Hashable {
    let id: Int
    let task_id: Int
    let vendor: String
    let summary: String
    let detail: String?
}

struct TasksResp: Codable {
    let tasks: [TaskItem]
    let workers: [Worker]
    let approvals: [Approval]
    let repos: [String]
    /// Connectors a Claude worker has signed in (Gmail, Google Calendar, Google Drive…).
    let connectors: [String]
    let now: Double
}

extension TasksResp {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tasks = try c.decode([TaskItem].self, forKey: .tasks)
        workers = try c.decode([Worker].self, forKey: .workers)
        approvals = try c.decode([Approval].self, forKey: .approvals)
        repos = try c.decode([String].self, forKey: .repos)
        connectors = try c.decodeIfPresent([String].self, forKey: .connectors) ?? []
        now = try c.decode(Double.self, forKey: .now)
    }
}

struct TaskEvent: Codable, Identifiable {
    let id: Int
    let at: Double
    let kind: String
    let text: String
}

/// A message the user sent to a task's session: queued for the end of its turn, sent now, or a side question.
struct SessionMessage: Codable, Identifiable, Hashable {
    let id: Int
    let taskId: Int
    let at: Double
    let kind: String      // queue | now | side
    let text: String
    let state: String     // pending | sent | done | dropped
    let answer: String?
    let answeredAt: Double?
}

struct TaskDetail: Codable {
    let task: TaskItem
    let events: [TaskEvent]
    let messages: [SessionMessage]
}

extension TaskDetail {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        task = try c.decode(TaskItem.self, forKey: .task)
        events = try c.decode([TaskEvent].self, forKey: .events)
        messages = try c.decodeIfPresent([SessionMessage].self, forKey: .messages) ?? []
    }
}

struct Empty: Codable {}

/// Permission modes, and the connectors a task may use. Same words as the web dashboard.
enum Modes {
    static let all = ["ask", "auto", "bypass", "plan"]
    static let label = ["ask": "Ask first", "auto": "Auto mode", "bypass": "Bypass permissions", "plan": "Plan only"]
    static let name = ["ask": "ask first", "auto": "auto mode", "bypass": "bypass permissions", "plan": "plan only"]
    static let note = [
        "auto": "Auto mode: no questions. The agent's own reviewer decides what is safe to run.",
        "bypass": "Bypass permissions: no sandbox and no questions. It can change anything on the Mac that runs it.",
        "plan": "Plan only: it reads, changes nothing, and ends with a plan. Say go ahead to run it.",
    ]
    static let icon = ["ask": "hand.raised", "auto": "bolt", "bypass": "exclamationmark.shield", "plan": "list.bullet.clipboard"]
}

enum Connectors {
    static let drive = ["Google Drive", "Google Docs", "Google Sheets", "Google Slides"]
    /// "Google Calendar" reads as "Calendar".
    static func short(_ name: String) -> String { name.hasPrefix("Google ") ? String(name.dropFirst(7)) : name }
}

enum Names {
    static let vendors = ["claude": "Claude", "codex": "Codex", "agy": "Antigravity"]

    static func vendor(_ id: String, _ state: StateResp?) -> String {
        vendors[id] ?? state?.extra?[id]?.name ?? id
    }

    static let status: [String: String] = [
        "queued": "Queued", "running": "Running", "testing": "Testing", "reviewing": "In review",
        "merging": "Merging", "deploying": "Deploying", "merged": "Merged", "deployed": "Deployed",
        "deploy_failed": "Deploy failed", "pr_open": "PR open", "done_local": "Done, not pushed",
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

    /// "3:07 PM"
    static func clock(_ t: Double) -> String {
        Date(timeIntervalSince1970: t).formatted(date: .omitted, time: .shortened)
    }
}
