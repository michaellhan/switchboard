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
    enum CodingKeys: String, CodingKey { case fallback = "default", options }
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

    var title: String { prompt.split(separator: "\n").first.map(String.init) ?? prompt }
    var isLive: Bool { ["queued", "running", "testing", "reviewing", "merging", "deploying"].contains(status) }
    var canRetry: Bool { ["held", "failed", "cancelled", "no_changes"].contains(status) }
}

struct Approval: Codable, Identifiable {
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
    let now: Double
}

struct TaskEvent: Codable, Identifiable {
    let id: Int
    let at: Double
    let kind: String
    let text: String
}

struct TaskDetail: Codable {
    let task: TaskItem
    let events: [TaskEvent]
}

struct Empty: Codable {}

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
}
