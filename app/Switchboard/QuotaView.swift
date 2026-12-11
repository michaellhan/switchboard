import SwiftUI

struct QuotaView: View {
    @EnvironmentObject var store: Store
    @State private var refreshing = false

    var body: some View {
        List {
            if store.error != nil { ErrorBanner() }
            if let s = store.state {
                ForEach(["claude", "codex", "agy"], id: \.self) { id in
                    if let v = s.vendors[id] { VendorCard(verdict: v, now: s.now) }
                }
                if let extra = s.extra, !extra.isEmpty {
                    Section("Extra models") {
                        ForEach(extra.keys.sorted(), id: \.self) { id in
                            if let e = extra[id] { LabeledContent(e.name, value: extraLine(e)) }
                        }
                    }
                }
                Section("Who gets each kind of task now") {
                    ForEach(s.routes.keys.sorted(), id: \.self) { cls in
                        if let d = s.routes[cls] {
                            LabeledContent(cls.replacingOccurrences(of: "_", with: " "), value: routeLine(d, s))
                        }
                    }
                }
                if let workers = store.tasks?.workers, !workers.isEmpty {
                    Section("Macs") {
                        ForEach(workers) { w in LabeledContent(w.host, value: workerLine(w, now: store.tasks?.now ?? s.now, s)) }
                    }
                }
                if let warn = s.modelWarnings, !warn.isEmpty {
                    Section("Warnings") {
                        ForEach(warn, id: \.self) { Label($0, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) }
                    }
                }
            } else if store.configured, store.error == nil {
                ProgressView()
            }
        }
        .navigationTitle("Quota")
        .refreshable { await store.refreshQuota() }
        .toolbar {
            ToolbarItem {
                Button {
                    Task { refreshing = true; await store.refreshQuota(); refreshing = false }
                } label: {
                    Label("Read quota now", systemImage: "arrow.clockwise")
                }
                .disabled(refreshing)
            }
        }
    }

    private func extraLine(_ e: ExtraSource) -> String {
        if e.models.isEmpty { return e.cap != nil ? "waiting for its API key" : "no model downloaded" }
        var s = "\(e.models.count) model\(e.models.count == 1 ? "" : "s") on \(e.hosts.joined(separator: ", "))"
        if let cap = e.cap { s += " · \(e.spent.formatted(.currency(code: "USD"))) of \(cap.formatted(.currency(code: "USD")))" }
        return s
    }

    private func routeLine(_ d: Decision, _ s: StateResp) -> String {
        guard let p = d.pick else { return "queue until a reset" }
        var line = "\(Names.vendor(p.vendor, s)) · \(p.model)"
        if let r = d.reviewer { line += ", reviewed by \(Names.vendor(r.vendor, s))" }
        return line
    }

    private func workerLine(_ w: Worker, now: Double, _ s: StateResp) -> String {
        guard now - w.seenAt < 120 else { return "offline (\(When.ago(w.seenAt, now: now)))" }
        let who = (w.vendors ?? []).map { Names.vendor($0, s) }.joined(separator: ", ")
        return "\(who.isEmpty ? "no vendor signed in" : who) · \(w.running?.count ?? 0)/\(w.maxRunning ?? 0) running"
    }
}

struct VendorCard: View {
    let verdict: VendorVerdict
    let now: Double

    var body: some View {
        Section {
            ForEach(verdict.windows) { w in
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(w.label.capitalized).font(.subheadline.weight(.medium))
                        Spacer()
                        if let used = w.usedPct { Text("\(Int(used.rounded()))% used").font(.subheadline).monospacedDigit() }
                    }
                    ProgressView(value: min(max((w.usedPct ?? 0) / 100, 0), 1)).tint(Tint.quota(w.state))
                    HStack {
                        if let r = w.resetsAt { Text("Resets \(When.until(r, now: now))") }
                        if w.stale == true { Text("· reading is old") }
                        Spacer()
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
                .padding(.vertical, 2)
            }
            if verdict.windows.isEmpty { Text("No reading yet.").foregroundStyle(.secondary) }
        } header: {
            HStack {
                Text(Names.vendors[verdict.vendor] ?? verdict.vendor)
                Spacer()
                Pill(text: verdict.state, color: Tint.quota(verdict.state))
            }
        }
    }
}
