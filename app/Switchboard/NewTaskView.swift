import SwiftUI

struct NewTaskView: View {
    @EnvironmentObject var store: Store
    @Binding var section: Pane
    @State private var repo = UserDefaults.standard.string(forKey: "lastRepo") ?? ""
    @State private var cls = ""
    @State private var vendor = ""
    @State private var model = ""
    @State private var prompt = ""
    @State private var busy = false
    @State private var problem: String?
    @State private var plan: Decision?

    private var extra: ExtraSource? { store.state?.extra?[vendor] }
    private var extras: [(id: String, source: ExtraSource)] {
        (store.state?.extra ?? [:]).filter { !$0.value.models.isEmpty }.sorted { $0.key < $1.key }.map { ($0.key, $0.value) }
    }
    private var ready: Bool {
        !repo.isEmpty && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (extra == nil || !model.isEmpty)
    }

    var body: some View {
        Form {
            Section {
                Picker("Repo", selection: $repo) {
                    Text("Choose…").tag("")
                    ForEach(store.tasks?.repos ?? [], id: \.self) { Text($0).tag($0) }
                }
                Picker("Kind of task", selection: $cls) {
                    Text("Auto").tag("")
                    ForEach((store.state?.routes ?? [:]).keys.sorted(), id: \.self) {
                        Text($0.replacingOccurrences(of: "_", with: " ")).tag($0)
                    }
                }
                Picker("Who runs it", selection: $vendor) {
                    Text("Auto (by quota)").tag("")
                    ForEach(["claude", "codex", "agy"], id: \.self) { Text(Names.vendors[$0] ?? $0).tag($0) }
                    ForEach(extras, id: \.id) { Text($0.source.name).tag($0.id) }
                }
                if let extra {
                    Picker("Model", selection: $model) {
                        ForEach(extra.ordered, id: \.self) { Text($0).tag($0) }
                    }
                    if let cap = extra.cap {
                        Text("Paid per token: \(extra.spent, format: .currency(code: "USD")) of \(cap, format: .currency(code: "USD")) used this month.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            Section("What should it do?") {
                TextEditor(text: $prompt)
                    .frame(minHeight: 120)
                    .overlay(alignment: .topLeading) {
                        if prompt.isEmpty {
                            Text("e.g. fix the nav overlap on the website's mobile menu")
                                .foregroundStyle(.tertiary)
                                .padding(.top, 8)
                                .padding(.leading, 5)
                                .allowsHitTesting(false)
                        }
                    }
            }
            Section {
                Button {
                    Task { await run() }
                } label: {
                    if busy { ProgressView() } else { Text("Run").frame(maxWidth: .infinity) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(!ready || busy)
                Button("Who would do it?") { Task { await preview() } }
                    .disabled(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || extra != nil)
                if let problem { Text(problem).foregroundStyle(.red).font(.callout) }
            }
            if let plan {
                Section("Plan") {
                    if let p = plan.pick {
                        LabeledContent("Runs on", value: "\(Names.vendor(p.vendor, store.state)) · \(p.model)")
                    } else {
                        Text("Nothing is free right now; it would wait in the queue.")
                    }
                    if let r = plan.reviewer {
                        LabeledContent("Reviewed by", value: "\(Names.vendor(r.vendor, store.state)) · \(r.model)")
                    }
                    ForEach(plan.reasons, id: \.self) { Text($0).font(.caption).foregroundStyle(.secondary) }
                }
            }
        }
        .formStyle(.grouped)
        .navigationTitle("New task")
        .onChange(of: vendor) { model = extra?.ordered.first ?? "" }
    }

    private func run() async {
        busy = true
        defer { busy = false }
        do {
            try await store.submit(repo: repo, prompt: prompt.trimmingCharacters(in: .whitespacesAndNewlines), cls: cls,
                                   vendor: vendor, model: extra == nil ? nil : model)
            prompt = ""
            plan = nil
            problem = nil
            section = .tasks
        } catch {
            problem = error.localizedDescription
        }
    }

    private func preview() async {
        do {
            plan = try await store.preview(prompt: prompt, cls: cls)
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }
}
