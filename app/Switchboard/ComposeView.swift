import SwiftUI

/// Start a task: one prompt box with its choices as chips underneath, and under that the line it would take.
struct ComposeView: View {
    @EnvironmentObject var store: Store
    @Environment(\.horizontalSizeClass) private var width
    let go: (Route) -> Void
    @State private var repo = UserDefaults.standard.string(forKey: "lastRepo") ?? ""
    @State private var cls = ""
    @State private var vendor = ""
    @State private var model = ""
    @State private var prompt = ""
    @State private var busy = false
    @State private var problem: String?
    @State private var plan: Decision?
    @FocusState private var typing: Bool

    private var extra: ExtraSource? { store.state?.extra?[vendor] }
    private var extras: [(id: String, source: ExtraSource)] {
        (store.state?.extra ?? [:]).filter { !$0.value.models.isEmpty }.sorted { $0.key < $1.key }.map { ($0.key, $0.value) }
    }
    private var trimmed: String { prompt.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var ready: Bool { !repo.isEmpty && !trimmed.isEmpty && (extra == nil || !model.isEmpty) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 10) {
                    Mark(size: 28)
                    Text("What should get done?").font(.title.weight(.semibold))
                }
                composer
                route.padding(.horizontal, 4)
                if let problem {
                    Text(problem).font(.callout).foregroundStyle(Theme.bad).padding(.horizontal, 4)
                }
            }
            .frame(maxWidth: 700, alignment: .leading)
            .padding(.horizontal, 24)
            .padding(.top, width == .compact ? 20 : 96)
            .padding(.bottom, 24)
            .frame(maxWidth: .infinity)
        }
        .background(Theme.bg)
        .navigationTitle("New task")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #else
        .onAppear { typing = true }
        #endif
        .onChange(of: vendor) { model = extra?.ordered.first ?? "" }
        // Ask the router who would take it, a moment after typing stops.
        .task(id: "\(vendor)|\(cls)|\(trimmed)") {
            guard vendor.isEmpty, !trimmed.isEmpty else { plan = nil; return }
            try? await Task.sleep(for: .milliseconds(700))
            guard !Task.isCancelled else { return }
            if let d = try? await store.preview(prompt: trimmed, cls: cls) { plan = d }
        }
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextEditor(text: $prompt)
                .focused($typing)
                .font(.body)
                .scrollContentBackground(.hidden)
                .frame(height: 110)
                .overlay(alignment: .topLeading) {
                    if prompt.isEmpty {
                        Text("Fix the nav overlap on the website's mobile menu…")
                            .foregroundStyle(Theme.muted)
                            .padding(.leading, 5)
                            #if os(iOS)
                            .padding(.top, 8)
                            #endif
                            .allowsHitTesting(false)
                    }
                }
            HStack(spacing: 8) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        menu("folder", repo.isEmpty ? "Choose repo" : repo, selection: $repo) {
                            ForEach(store.tasks?.repos ?? [], id: \.self) { Text($0).tag($0) }
                        }
                        menu("square.grid.2x2", cls.isEmpty ? "Auto kind" : pretty(cls), selection: $cls) {
                            Text("Auto kind").tag("")
                            ForEach((store.state?.routes ?? [:]).keys.sorted(), id: \.self) { Text(pretty($0)).tag($0) }
                        }
                        menu("arrow.triangle.branch", vendor.isEmpty ? "Auto by quota" : Names.vendor(vendor, store.state), selection: $vendor) {
                            Text("Auto by quota").tag("")
                            ForEach(["claude", "codex", "agy"], id: \.self) { Text(Names.vendors[$0] ?? $0).tag($0) }
                            ForEach(extras, id: \.id) { Text($0.source.name).tag($0.id) }
                        }
                        if let extra {
                            menu("cpu", model.isEmpty ? "Choose model" : model, selection: $model) {
                                ForEach(extra.ordered, id: \.self) { Text($0).tag($0) }
                            }
                        }
                    }
                    .padding(.vertical, 1)
                }
                Button { Task { await run() } } label: {
                    Group {
                        if busy {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.up").font(.system(size: 14, weight: .bold))
                        }
                    }
                    .foregroundStyle(Theme.bg)
                    .frame(width: 36, height: 36)
                    .background(Theme.text.opacity(ready && !busy ? 1 : 0.25), in: Circle())
                    .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(!ready || busy)
                .keyboardShortcut(.return, modifiers: .command)
                .accessibilityLabel("Run task")
            }
        }
        .padding(12)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(typing ? Theme.faint : Theme.rule))
        .shadow(color: .black.opacity(0.06), radius: 14, y: 5)
    }

    /// Who would take it: the router's answer, or the choice that overrides it.
    @ViewBuilder private var route: some View {
        if let extra {
            VStack(alignment: .leading, spacing: 6) {
                PatchLine(pick: Pick(vendor: vendor, model: model, billing: nil))
                Text(extra.cap.map {
                    "Paid per token: \(extra.spent.formatted(.currency(code: "USD"))) of \($0.formatted(.currency(code: "USD"))) used this month. Reviewed before it merges."
                } ?? "Runs on your own Mac, one task at a time. Reviewed before it merges.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            }
        } else if !vendor.isEmpty {
            PatchLine(pick: Pick(vendor: vendor, model: "picked by you", billing: nil))
        } else if let plan {
            VStack(alignment: .leading, spacing: 6) {
                PatchLine(pick: plan.pick, reviewer: plan.reviewer)
                ForEach(plan.reasons, id: \.self) { Text($0).font(.caption).foregroundStyle(Theme.muted) }
            }
        } else {
            Text("Switchboard gives it to whichever plan has quota to spare, and a second vendor reviews the work.")
                .font(.callout)
                .foregroundStyle(Theme.muted)
        }
    }

    private func menu<V: View>(_ icon: String, _ text: String, selection: Binding<String>, @ViewBuilder options: () -> V) -> some View {
        Menu {
            Picker(text, selection: selection) { options() }.pickerStyle(.inline).labelsHidden()
        } label: {
            Chip(icon: icon, text: text)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
    }

    private func pretty(_ cls: String) -> String { cls.replacingOccurrences(of: "_", with: " ") }

    private func run() async {
        busy = true
        defer { busy = false }
        do {
            try await store.submit(repo: repo, prompt: trimmed, cls: cls, vendor: vendor, model: extra == nil ? nil : model)
            prompt = ""
            plan = nil
            problem = nil
            await store.refresh()
            if let newest = store.tasks?.tasks.map(\.id).max() { go(.task(newest)) }
        } catch {
            problem = error.localizedDescription
        }
    }
}
