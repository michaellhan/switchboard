import SwiftUI

/// How much of each plan is left, and who would get each kind of task right now.
struct QuotaView: View {
    @EnvironmentObject var store: Store
    @Environment(\.horizontalSizeClass) private var width
    @State private var refreshing = false
    @State private var adding: AddingTo?
    @State private var addingDevice = false
    @State private var editingWorker: Worker?
    private let columns = [GridItem(.adaptive(minimum: 220), spacing: 13, alignment: .top)]
    private var compact: Bool { width == .compact }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: compact ? 18 : 24) {
                if !compact {
                    HStack {
                        Text("Quota and routing").font(.ui(.title2).weight(.semibold))
                        Spacer()
                        Button {
                            Task { refreshing = true; await store.refreshQuota(); await store.refresh(); refreshing = false }
                        } label: {
                            Label(refreshing ? "Reading…" : "Read now", systemImage: "arrow.clockwise")
                        }
                        .buttonStyle(QuietButton())
                        .disabled(refreshing)
                    }
                }
                InsightQuotaLinks()
                if let s = store.state {
                    LazyVGrid(columns: columns, alignment: .leading, spacing: 12) {
                        ForEach(["claude", "codex", "agy"], id: \.self) { id in
                            if let v = s.vendors[id] {
                                VendorCard(verdict: v, now: s.now,
                                           hosts: s.accountHosts.map { $0[id] ?? [:] },
                                           add: s.accountHosts != nil && id != "agy" ? { adding = AddingTo(id: id) } : nil)
                            }
                        }
                    }
                    if let warn = s.modelWarnings, !warn.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(warn, id: \.self) {
                                Label($0, systemImage: "exclamationmark.triangle.fill").font(.ui(.callout)).foregroundStyle(Theme.warn)
                            }
                        }
                    }
                    group("Who gets each kind of task now") {
                        rows(s.routes.keys.sorted()) { cls in
                            Text(cls.replacingOccurrences(of: "_", with: " ")).font(.ui(.callout).weight(.medium))
                            PatchLine(pick: s.routes[cls]?.pick, reviewer: s.routes[cls]?.reviewer)
                        }
                    }
                    if let extra = s.extra, !extra.isEmpty {
                        group("Extra models") {
                            rows(extra.keys.sorted()) { id in
                                HStack(spacing: 7) {
                                    Lamp(color: Tint.vendor(id))
                                    Text(extra[id]?.name ?? id).font(.ui(.callout).weight(.medium))
                                }
                                Text(extra[id].map(extraLine) ?? "").font(.ui(.caption)).foregroundStyle(Theme.muted)
                            }
                        }
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            SectionLabel("Devices")
                            Spacer()
                            Button { addingDevice = true } label: {
                                Label("Add device", systemImage: "plus")
                            }
                            .buttonStyle(QuietButton())
                        }
                        if let workers = store.tasks?.workers, !workers.isEmpty {
                            rows(workers.map(\.host)) { host in
                                if let w = workers.first(where: { $0.host == host }) {
                                    let online = (store.tasks?.now ?? s.now) - w.seenAt < 120
                                    let icon = w.role == "server" ? "server.rack" : (w.platform == "darwin" ? "laptopcomputer" : "desktopcomputer")
                                    let dotColor = !online ? Theme.faint : (w.paused == true ? Theme.warn : Theme.ok)
                                    VStack(alignment: .leading, spacing: 10) {
                                        HStack(alignment: .center, spacing: 11) {
                                            IconBadge(systemName: icon, color: dotColor, size: 32)
                                            VStack(alignment: .leading, spacing: 3) {
                                                HStack(spacing: 6) {
                                                    Text(w.displayName).font(.ui(.callout).weight(.semibold)).lineLimit(1)
                                                    if let l = w.label, !l.isEmpty {
                                                        Text(w.host).font(.ui(.caption).monospaced()).foregroundStyle(Theme.muted).lineLimit(1)
                                                    }
                                                }
                                                Text(workerLine(w, now: store.tasks?.now ?? s.now, s))
                                                    .font(.ui(.caption))
                                                    .foregroundStyle(Theme.muted)
                                                    .lineLimit(2)
                                            }
                                            Spacer(minLength: 4)
                                            if !compact {
                                                Button("Configure") { editingWorker = w }
                                                    .buttonStyle(QuietButton())
                                            }
                                        }
                                        HStack(spacing: 6) {
                                            if let tag = DeviceTags.platform(w.platform) { DeviceBadge(text: tag) }
                                            if w.role == "server" { DeviceBadge(text: "Server") }
                                            if w.home == true { DeviceBadge(text: "Home", color: Theme.ok) }
                                            if w.paused == true { DeviceBadge(text: "Paused", color: Theme.warn) }
                                            Spacer(minLength: 4)
                                            if compact {
                                                Button("Configure") { editingWorker = w }
                                                    .buttonStyle(QuietButton())
                                            }
                                        }
                                    }
                                }
                            }
                        } else {
                            Text("No workers have checked in yet.")
                                .font(.ui(.callout))
                                .foregroundStyle(Theme.muted)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .card()
                        }
                    }
                } else if let e = store.error {
                    Text(e).font(.ui(.callout)).foregroundStyle(Theme.bad)
                } else {
                    ProgressView()
                }
            }
            .frame(maxWidth: 860, alignment: .leading)
            .padding(.horizontal, compact ? 16 : 24)
            .padding(.vertical, compact ? 14 : 24)
            .frame(maxWidth: .infinity)
        }
        .background(Theme.bg)
        .refreshable { await store.refreshQuota(); await store.refresh() }
        .sheet(item: $adding) { AddAccountSheet(vendor: $0.id) }
        .sheet(isPresented: $addingDevice) { AddDeviceSheet(initialTab: .worker) }
        .sheet(item: $editingWorker) { EditWorkerSheet(worker: $0) }
        .navigationTitle("Quota")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { refreshing = true; await store.refreshQuota(); await store.refresh(); refreshing = false }
                } label: {
                    if refreshing {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.clockwise").font(.ui(15, weight: .medium))
                    }
                }
                .disabled(refreshing)
                .accessibilityLabel("Refresh quota now")
            }
        }
        #endif
    }

    private func group<V: View>(_ title: String, @ViewBuilder content: () -> V) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(title)
            content()
        }
    }

    /// A card of two-line rows separated by rules.
    private func rows<V: View>(_ keys: [String], @ViewBuilder row: @escaping (String) -> V) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(keys.enumerated()), id: \.element) { i, key in
                if i > 0 { Rectangle().fill(Theme.ruleSoft).frame(height: 1) }
                VStack(alignment: .leading, spacing: 4) { row(key) }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 15)
                    .padding(.vertical, 11)
            }
        }
        .card(padding: 0)
    }

    private func extraLine(_ e: ExtraSource) -> String {
        if e.models.isEmpty { return e.cap != nil ? "Waiting for its API key" : "No model downloaded" }
        var s = "\(e.models.count) model\(e.models.count == 1 ? "" : "s") on \(e.hosts.joined(separator: ", "))"
        if let cap = e.cap { s += " · \(e.spent.formatted(.currency(code: "USD"))) of \(cap.formatted(.currency(code: "USD"))) this month" }
        return s
    }

    private func workerLine(_ w: Worker, now: Double, _ s: StateResp) -> String {
        guard now - w.seenAt < 120 else { return "Offline, last seen \(When.ago(w.seenAt, now: now))" }
        let who = (w.vendors ?? []).map { Names.vendor($0, s) }.joined(separator: ", ")
        return "\(who.isEmpty ? "No vendor signed in" : who) · \(w.running?.count ?? 0) of \(w.maxRunning ?? 0) running"
    }
}

/// The vendor whose "Add account" was pressed.
private struct AddingTo: Identifiable { let id: String }

struct VendorCard: View {
    let verdict: VendorVerdict
    let now: Double
    var hosts: [String: [String]]? = nil
    /// Sign another account in; nil for a vendor that can only keep one.
    var add: (() -> Void)? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Lamp(color: Tint.vendor(verdict.vendor), size: 10)
                Text(Names.vendors[verdict.vendor] ?? verdict.vendor).font(.ui(.headline))
                Spacer()
                StatusPill(text: Tint.quotaWord(verdict.state), color: Tint.quota(verdict.state), dot: false)
            }
            if let accounts = verdict.accounts, accounts.count > 1 {
                // Several logins: each with its own meters, the one the next task goes to first.
                ForEach(Array(accounts.enumerated()), id: \.element.id) { i, a in
                    let available = hosts.map { !($0[a.account] ?? []).isEmpty } ?? true
                    Rectangle().fill(Theme.rule).frame(height: 1)
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(a.account).font(.ui(.callout).weight(.semibold))
                        if i == 0 && available && a.state != "red" {
                            Text("next task").font(.ui(.caption2).weight(.semibold)).foregroundStyle(Theme.muted)
                        }
                        Spacer()
                        Text(available ? Tint.quotaWord(a.state) : "Unavailable")
                            .font(.ui(.caption2).weight(.semibold)).foregroundStyle(available ? Tint.quota(a.state) : Theme.muted)
                    }
                    meters(a.windows)
                }
            } else {
                meters(verdict.windows)
            }
            if let add { Button("Add account", action: add).buttonStyle(QuietButton()) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }

    @ViewBuilder private func meters(_ windows: [QuotaWindow]) -> some View {
        ForEach(windows) { w in
            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .firstTextBaseline) {
                    Text(w.key.hasSuffix(".limit_hit") ? "Limit reached" : w.label.capitalized).font(.ui(.caption)).foregroundStyle(Theme.muted)
                    Spacer()
                    if let used = w.usedPct {
                        Text("\(Int(used.rounded()))%").font(.ui(.callout).monospaced().monospacedDigit().weight(.medium))
                    }
                }
                Meter(value: (w.usedPct ?? 0) / 100, color: Tint.quota(w.state))
                Text(resetLine(w)).font(.ui(.caption2)).foregroundStyle(Theme.muted)
            }
        }
        if windows.isEmpty {
            Text("No reading yet.").font(.ui(.callout)).foregroundStyle(Theme.muted)
        }
    }

    private func resetLine(_ w: QuotaWindow) -> String {
        var s = w.resetsAt.map { "Resets \(When.until($0, now: now))" } ?? "No reset time"
        if w.stale == true { s += " · reading is old" }
        return s
    }
}
