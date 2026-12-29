import SwiftUI

/// Start a task: one prompt box with its choices as chips underneath, and under that the line it would take.
struct ComposeView: View {
    @EnvironmentObject var store: Store
    @Environment(\.horizontalSizeClass) private var width
    let go: (Route) -> Void
    /// "" = Auto (switchboard picks a project, or names a new one), "none" = no repo, "new" = a new project named below.
    @State private var repo = ""
    @State private var newName = ""
    @StateObject private var guessing = Guessing()
    private var guess: RepoGuess? { guessing.guess }
    @State private var host = ""
    @State private var cls = ""
    @State private var vendor = ""
    @State private var model = ""
    /// The model /model picked along with another vendor, for when the vendor's own change has gone through.
    @State private var modelNext: String?
    /// How hard it thinks: "" = the vendor's own default.
    @State private var effort = ""
    @ObservedObject private var catalog = Catalog.shared
    @State private var prompt = ""
    @State private var busy = false
    @State private var problem: String?
    @State private var plan: Decision?
    @FocusState private var typing: Bool
    // The Uncensored switch stays on until it's tapped again, and remembers the model last picked.
    @AppStorage("uncensored") private var unc = false
    @AppStorage("uncensoredPick") private var uncPick = ""
    @State private var uncOver = false
    /// How much it may do without asking (Modes.asked); the last pick is remembered.
    @AppStorage("modePick") private var savedMode = "smart"
    /// What auto mode, the default, comes to for what is typed.
    @State private var smart: ModeGuess?
    /// The tools menu: "auto", "none", one connector's name, "drive" (the Drive family) or "all".
    @State private var tools = "auto"
    /// The files picked to go with the prompt.
    @StateObject private var uploads = Uploads()
    @StateObject private var suggest = Suggester()
    /// A drag with files is over the box.
    @State private var dropping = false
    /// The microphone is on.
    @State private var hearing = false
    @ObservedObject private var dictation = Dictation.shared
    /// Race or split ("" for neither), and whether a race waits for a go-ahead after the judge picks.
    @State private var multi = ""
    @State private var raceAsk = false
    /// The Options button: every choice on show, or only the ones changed from their defaults.
    @AppStorage("composeMore") private var more = false
    /// The options sheet, which has the choices on a phone: they don't fit above the keyboard.
    /// `-startOptions YES` on the command line opens it first; used when checking the UI.
    @State private var options = UserDefaults.standard.bool(forKey: "startOptions")
    /// Both need a project to change: not for no repo or a plan-only task.
    private var multiOk: Bool { repo != "none" && !repo.hasPrefix("folder:") && mode != "plan" }
    private var multiPick: String { multiOk ? multi : "" }
    /// The project whose files "@" offers: only one picked by hand.
    private var mentionRepo: String? { ["", "none", "new"].contains(repo) || repo.hasPrefix("folder:") ? nil : repo }
    /// The topic folders the projects sit in: a task can read a whole one.
    private var folders: [String] {
        Array(Set((store.tasks?.repos ?? []).filter { $0.contains("/") && !$0.hasPrefix("archive/") }.compactMap { $0.split(separator: "/").first.map(String.init) })).sorted()
    }

    private var uncModels: [ModelOpt] { store.state?.uncensored?.options ?? [] }
    private var uncOn: Bool { unc && !uncModels.isEmpty }
    /// The model menu on "Auto by kind" (the default): the daemon uses the model set in Settings for the task's kind.
    private var uncAuto: Bool { uncOn && !uncModels.contains { $0.key == uncPick } }
    private var uncChoice: ModelOpt? {
        if uncAuto { return store.state?.uncensored?.pick(for: cls) ?? uncModels.first }
        return uncModels.first { $0.key == uncPick } ?? store.state?.uncensored?.fallback ?? uncModels.first
    }
    /// What the task runs on: the Uncensored pick, or the menus' choice ("" = the router decides).
    private var runVendor: String { uncOn ? uncChoice?.vendor ?? "" : vendor }
    private var runModel: String? { uncOn ? uncChoice?.model : (extra == nil && model.isEmpty ? nil : model) }
    /// The efforts the picked vendor offers; none for the extra sources and the Uncensored switch.
    private var efforts: [String] { uncOn ? [] : catalog.efforts(for: vendor) }

    private var extra: ExtraSource? { store.state?.extra?[vendor] }
    private var runExtra: ExtraSource? { store.state?.extra?[runVendor] }
    private var extras: [(id: String, source: ExtraSource)] {
        (store.state?.extra ?? [:]).filter { !$0.value.models.isEmpty }.sorted { $0.key < $1.key }.map { ($0.key, $0.value) }
    }
    private var mode: String { Modes.asked(savedMode) }
    /// The mode it would run in.
    private var modeNow: String { mode == "smart" ? smart?.mode ?? "auto" : mode }
    private var modeLabel: String { mode == "smart" && modeNow == "bypass" ? "Auto: bypass permissions" : Modes.askedLabel(mode) }
    private var modeNote: String? {
        guard mode == "smart" else { return Modes.note[mode] }
        guard modeNow == "bypass" else { return nil }
        return "Bypass permissions, because \(smart?.why ?? "the request needs it"): no sandbox and no questions. Pick \u{201C}\(Modes.askedLabel("auto"))\u{201D} to keep the sandbox."
    }
    private var connectors: [String] { store.tasks?.connectors ?? [] }
    private var driveFamily: [String] { connectors.filter { Connectors.drive.contains($0) } }
    /// The connectors picked by hand: nil when the daemon should read the prompt (Auto tools), [] for none.
    private var toolsPick: [String]? {
        guard !connectors.isEmpty else { return nil }
        switch tools {
        case "none": return []
        case "all": return connectors
        case "drive": return driveFamily.isEmpty ? nil : driveFamily
        default: return connectors.contains(tools) ? [tools] : nil
        }
    }
    private var toolsLabel: String {
        guard let pick = toolsPick else { return "Auto tools" }
        return pick.isEmpty ? "No tools" : tools == "all" ? "All connected" : tools == "drive" ? "Drive and Docs" : Connectors.short(tools)
    }
    /// The connectors this task would use. They live in Claude Code, so only when Claude can take it.
    private var uses: [String] {
        guard runVendor.isEmpty || runVendor == "claude" else { return [] }
        return toolsPick ?? (trimmed.isEmpty ? [] : plan?.tools ?? [])
    }
    private var typed: String { prompt.trimmingCharacters(in: .whitespacesAndNewlines) }
    /// The request as it will run: without a command in front of it.
    private var trimmed: String { Slash.bare(prompt, commands) }
    private var ready: Bool { !typed.isEmpty && newOk && (runExtra == nil || !(runModel ?? "").isEmpty) && uploads.settled }
    private var newClean: String { newName.trimmingCharacters(in: .whitespaces).lowercased() }
    private var newOk: Bool { repo != "new" || newClean.range(of: "^[a-z]+/[a-z0-9][a-z0-9-]{0,39}$", options: .regularExpression) != nil }
    private var repoLabel: String {
        switch repo {
        case "": guard let g = guess else { return "Auto project" }
            return g.mode == "none" ? "Auto: no repo" : g.mode == "new" ? "Auto: new \(g.short)" : g.mode == "folder" ? "Auto: all of \(g.repo)" : "Auto: \(g.short)"
        case "none": return "No repo"
        case "new": return "New project"
        default: return repo.hasPrefix("folder:") ? "All of \(repo.dropFirst(7))" : repo
        }
    }
    private var repoIcon: String { repo.hasPrefix("folder:") || (repo.isEmpty && guess?.mode == "folder") ? "folder.fill" : repo == "none" || (repo.isEmpty && guess?.mode == "none") ? "bubble.left" : repo == "new" || (repo.isEmpty && guess?.mode == "new") ? "folder.badge.plus" : "folder" }

    private var compact: Bool { width == .compact }

    private var workers: [Worker] {
        (store.tasks?.workers ?? []).sorted { $0.host < $1.host }
    }

    private var deviceMenu: some View {
        let selected = workers.first { $0.host == host }
        let now = store.tasks?.now ?? Date().timeIntervalSince1970
        return menu("Device", "desktopcomputer", host.isEmpty ? "Auto device" : selected?.displayName ?? host, selection: $host) {
            Text("Auto device").tag("")
            MenuDivider()
            ForEach(workers) { worker in
                let name = worker.displayName == worker.host ? worker.host : "\(worker.displayName) (\(worker.host))"
                let status = worker.paused == true ? "Paused" : now - worker.seenAt < 120 ? "Online" : "Offline"
                Text("\(name) · \(status)").tag(worker.host)
            }
            if !host.isEmpty && selected == nil {
                Text("\(host) · Unavailable").tag(host)
            }
        }
        .accessibilityLabel("Run on device")
    }

    private var onlineWorkerCount: Int {
        let now = store.tasks?.now ?? store.state?.now ?? Date().timeIntervalSince1970
        return (store.tasks?.workers ?? []).filter { now - $0.seenAt < 120 && $0.paused != true }.count
    }

    private var quickRepos: [String] {
        var seen = Set<String>()
        var out: [String] = []
        for t in (store.tasks?.tasks ?? []) where !t.repo.isEmpty && t.repoMode != "none" && t.repoMode != "folder" {
            if seen.insert(t.repo).inserted {
                out.append(t.repo)
                if out.count >= 5 { return out }
            }
        }
        for r in (store.tasks?.repos ?? []) where !r.hasPrefix("archive/") {
            if seen.insert(r).inserted {
                out.append(r)
                if out.count >= 5 { break }
            }
        }
        return out
    }

    var body: some View {
        Group {
            if compact {
                phoneBody
            } else {
                desktopBody
            }
        }
        .background(Theme.bg)
        .navigationTitle("New task")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            // Not on a phone, where it floats over the send button: a tap or a swipe above the box hides the keyboard.
            if !compact {
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button { typing = false } label: {
                        Image(systemName: "keyboard.chevron.compact.down")
                            .font(.ui(15, weight: .medium))
                    }
                    .accessibilityLabel("Hide keyboard")
                }
            }
        }
        #else
        .keyboardHome($typing)
        #endif
        .sheet(isPresented: $options) {
            OptionsSheet(reset: changed.isEmpty ? nil : reset) { choices(all: true) } lead: { PromptsChip(text: $prompt, commands: commands) }
                .environmentObject(store)
        }
        // A saved prompt or a command picked in the sheet lands in the box.
        .onChange(of: prompt) { options = false }
        .draft($prompt, key: Drafts.new)
        .onChange(of: prompt) { suggest.update(prompt, repo: mentionRepo, commands: commands, store: store) }
        .onChange(of: vendor) {
            model = modelNext ?? extra?.ordered.first ?? ""
            modelNext = nil
            if !efforts.contains(effort) { effort = "" }
        }
        .task { await catalog.load(store) }
        .onChange(of: repo) { if repo == "new", newName.isEmpty, let g = guess, g.mode == "new" { newName = g.repo } }
        // Auto: ask the daemon which project it's for. The Run lands where this ends up (the daemon keeps the answer).
        .onChange(of: "\(repo)|\(prompt)", initial: true) {
            if repo.isEmpty || trimmed.isEmpty { guessing.typed(prompt, trimmed) { try await store.guess(prompt: $0, draft: $1) } }
        }
        // Ask the router who would take it (and which connectors the prompt turns on), a moment after typing stops.
        .task(id: "\(runVendor)|\(cls)|\(trimmed)") {
            guard runVendor.isEmpty || runVendor == "claude", !trimmed.isEmpty else { plan = nil; return }
            try? await Task.sleep(for: .milliseconds(700))
            guard !Task.isCancelled else { return }
            if let d = try? await store.preview(prompt: trimmed, cls: cls) { plan = d }
        }
        // Auto mode: whether this request needs more than a sandbox gives, shown on the chip before it runs.
        .task(id: "\(mode)|\(trimmed)") {
            guard mode == "smart", !trimmed.isEmpty else { smart = nil; return }
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            if let g = try? await store.mode(for: trimmed), !Task.isCancelled { smart = g }
        }
    }

    private var desktopBody: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                VStack(alignment: .leading, spacing: 10) {
                    statusBanner
                    HStack(spacing: 11) {
                        Mark(size: 30)
                        Text("What should get done?").font(.ui(28, weight: .semibold))
                    }
                }
                composer
                if !quickRepos.isEmpty { quickRepoStrip }
                previewBlock
            }
            .frame(maxWidth: 720, alignment: .leading)
            .padding(.horizontal, 24)
            .padding(.top, 84)
            .padding(.bottom, 28)
            .frame(maxWidth: .infinity)
        }
    }

    private var phoneBody: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if onlineWorkerCount == 0 { statusBanner }
                if !quickRepos.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        SectionLabel("Project")
                        quickRepoStrip
                    }
                }
                if !trimmed.isEmpty || problem != nil || uploads.failed { previewBlock }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 20)
        }
        .scrollDismissesKeyboard(.interactively)
        .onTapGesture { typing = false }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                composer
                    .padding(.horizontal, 12)
                    .padding(.top, 10)
                    .padding(.bottom, 10)
            }
            .background {
                Rectangle()
                    .fill(.ultraThinMaterial)
                    .overlay(alignment: .top) { Rectangle().fill(Theme.ruleSoft).frame(height: 1) }
                    .ignoresSafeArea(edges: .bottom)
            }
        }
    }

    @ViewBuilder private var statusBanner: some View {
        let workers = onlineWorkerCount
        let readyVendors = ["claude", "codex", "agy"].filter {
            let st = store.state?.vendors[$0]?.state
            return st == "green" || st == "surplus" || st == "amber"
        }
        HStack(spacing: 8) {
            Lamp(color: workers > 0 ? Theme.ok : Theme.faint, live: workers > 0, size: 7)
            Text(workers > 0 ? "\(workers) device\(workers == 1 ? "" : "s") online" : "Waiting for a device")
                .font(.ui(12, weight: .medium))
                .foregroundStyle(Theme.muted)
            if !readyVendors.isEmpty {
                Text("·").foregroundStyle(Theme.faint)
                HStack(spacing: 4) {
                    ForEach(readyVendors, id: \.self) { id in
                        Circle().fill(Tint.vendor(id)).frame(width: 6, height: 6)
                    }
                }
                Text("\(readyVendors.count) ready")
                    .font(.ui(12))
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 6)
        .background(Theme.surface, in: Capsule())
        .overlay(Capsule().strokeBorder(Theme.rule, lineWidth: 1))
    }

    private var quickRepoStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 7) {
                repoPill(label: "Auto", value: "", icon: "sparkles")
                repoPill(label: "No repo", value: "none", icon: "bubble.left")
                ForEach(quickRepos, id: \.self) { r in
                    let short = r.split(separator: "/").last.map(String.init) ?? r
                    repoPill(label: short, value: r, icon: "folder")
                }
            }
            .padding(.vertical, 1)
        }
    }

    private func repoPill(label: String, value: String, icon: String) -> some View {
        let on = repo == value
        return Button { withAnimation(.easeOut(duration: 0.14)) { repo = value } } label: {
            HStack(spacing: 5) {
                Image(systemName: icon).font(.ui(11, weight: .medium))
                Text(label).font(.ui(12.5, weight: on ? .semibold : .medium)).lineLimit(1)
            }
            .foregroundStyle(on ? Theme.bg : Theme.muted)
            .padding(.horizontal, 11)
            .padding(.vertical, 6.5)
            .background(on ? Theme.text : Theme.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(on ? Theme.text : Theme.rule, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder private var previewBlock: some View {
        VStack(alignment: .leading, spacing: 10) {
            whereLine
            if multiOk { MultiHint(pick: $multi, ask: raceAsk, prompt: trimmed) }
            route
            if let note = modeNote {
                Text(note).font(.ui(.caption)).foregroundStyle(Theme.muted)
            }
            if let problem {
                Text(problem).font(.ui(.callout)).foregroundStyle(Theme.bad)
            }
            if uploads.failed {
                Text(Uploads.failedNote).font(.ui(.callout)).foregroundStyle(Theme.bad)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(padding: 14)
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            AttachmentTray(uploads: uploads)
            SuggestionList(suggest: suggest) { take($0) }
            // Return runs it on a Mac (Shift- or Option-Return for a new line); on an iPhone Return is a new line and the button runs it.
            TextField(hearing ? "Listening…" : "Fix the nav overlap on the website's mobile menu…", text: $prompt, axis: .vertical)
                .lineLimit(Self.lines)
                .textFieldStyle(.plain)
                .font(Theme.prose)
                .focused($typing)
                .padding(.horizontal, 4)
                .padding(.top, 2)
                .accessibilityLabel("What should get done?")
                .suggestionKeys(suggest, text: $prompt)
                .newlineKeys()
                #if os(macOS)
                .onSubmit {
                    typing = true
                    // Return takes the highlighted suggestion before it runs anything.
                    if let item = suggest.picked { take(item) } else { submit() }
                }
                #endif
            if compact, repo == "new" { nameField }
            HStack(alignment: .bottom, spacing: 8) {
                // The chips wrap onto a second row rather than run out of the box.
                ZStack {
                    Group {
                        if compact {
                            HStack(spacing: 2) {
                                AttachButton(uploads: uploads)
                                OptionsButton(changed: changed, warn: modeNow == "bypass") { typing = false; options = true }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        } else {
                            Flow(spacing: 2, lineSpacing: 4) {
                                AttachButton(uploads: uploads)
                                OptionsToggle(on: $more)
                                if more { PromptsChip(text: $prompt, commands: commands) }
                                choices(all: more)
                            }
                        }
                    }
                    .frame(height: hearing ? 0 : nil)
                    .clipped()
                    .opacity(hearing ? 0 : 1)
                    .allowsHitTesting(!hearing)
                    .accessibilityHidden(hearing)
                    if hearing { DictationControls() }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                let hideMic = hearing && !dictation.holding
                HStack(spacing: hideMic ? 0 : 8) {
                    MicButton(text: $prompt, hearing: $hearing, prominent: true)
                        .frame(width: hideMic ? 0 : nil, height: hideMic ? 0 : nil)
                        .clipped()
                        .opacity(hideMic ? 0 : 1)
                        .allowsHitTesting(!hideMic)
                    Button { submit() } label: { SendFace(ready: ready, busy: busy) }
                    .buttonStyle(.plain)
                    .disabled(!ready || busy)
                    .keyboardShortcut(.return, modifiers: .command)
                    .accessibilityLabel("Run task")
                }
            }
        }
        .padding(12)
        .composerBox(focused: typing || dropping, hearing: hearing)
        .takesAttachments(uploads, store: store, focused: typing, targeted: $dropping)
    }

    /// The task's choices: chips in the box, or rows in the options sheet on a phone. Without `all`, only the ones changed.
    @ViewBuilder private func choices(all: Bool) -> some View {
        if all || !repo.isEmpty {
        menu("Project", repoIcon, repoLabel, selection: $repo) {
            Text("Auto project").tag("")
            Text("No repo").tag("none")
            Text("New project…").tag("new")
            MenuDivider()
            ForEach(folders, id: \.self) { Text("All of \($0)").tag("folder:\($0)") }
            MenuDivider()
            ForEach(store.tasks?.repos ?? [], id: \.self) { Text($0).tag($0) }
        }
        }
        if repo == "new" {
            nameField
        }
        if all || !host.isEmpty { deviceMenu }
        if all || !cls.isEmpty {
        menu("Kind", "square.grid.2x2", cls.isEmpty ? "Auto kind" : pretty(cls), selection: $cls) {
            Text("Auto kind").tag("")
            ForEach((store.state?.routes ?? [:]).keys.sorted(), id: \.self) { Text(pretty($0)).tag($0) }
        }
        }
        if uncOn {
            menu("Model", "cpu", uncAuto ? "Auto by kind" : uncChoice?.model ?? "Choose model", selection: Binding(get: { uncAuto ? "auto" : uncChoice?.key ?? "" }, set: { uncPick = $0 })) {
                Text("Auto by kind").tag("auto")
                MenuDivider()
                ForEach(uncModels, id: \.key) { Text($0.vendor == "local" ? "\($0.model) (this Mac)" : $0.model).tag($0.key) }
            }
        } else if all || !vendor.isEmpty || !effort.isEmpty {
            if all || !vendor.isEmpty {
            menu("Agent", "arrow.triangle.branch", vendor.isEmpty ? "Auto by quota" : Names.vendor(vendor, store.state), selection: $vendor) {
                Text("Auto by quota").tag("")
                ForEach(["claude", "codex", "agy"], id: \.self) { Text(Names.vendors[$0] ?? $0).tag($0) }
                ForEach(extras, id: \.id) { Text($0.source.name).tag($0.id) }
            }
            if let extra {
                menu("Model", "cpu", model.isEmpty ? "Choose model" : model, selection: $model) {
                    ForEach(extra.ordered, id: \.self) { Text($0).tag($0) }
                }
            } else if let v = catalog.vendor(vendor), !v.models.isEmpty {
                ModelChip(vendor: v, model: $model)
            }
            }
            if !efforts.isEmpty, all || !effort.isEmpty { EffortChip(efforts: efforts, effort: $effort) }
        }
        if all || mode != "smart" || modeNow == "bypass" {
        menu("Permissions", Modes.icon[modeNow] ?? "hand.raised", modeLabel, tint: modeNow == "bypass" ? Theme.warn : Theme.text, selection: Binding(get: { mode }, set: { savedMode = $0 })) {
            ForEach(Modes.asked, id: \.self) { Text(Modes.askedLabel($0)).tag($0) }
        }
        .help("How much it may do without asking")
        }
        if !connectors.isEmpty, all || toolsPick != nil {
            menu("Tools", "puzzlepiece.extension", toolsLabel, selection: Binding(get: { toolsPick == nil ? "auto" : tools }, set: { tools = $0 })) {
                Text("Auto tools").tag("auto")
                Text("No tools").tag("none")
                ForEach(connectors.filter { !Connectors.drive.contains($0) }, id: \.self) { Text(Connectors.short($0)).tag($0) }
                if !driveFamily.isEmpty { Text("Drive and Docs").tag("drive") }
                Text("All connected").tag("all")
            }
        }
        if !uncModels.isEmpty, all || uncOn { uncSwitch }
        if multiOk, all || !multi.isEmpty { MultiChips(pick: $multi, ask: $raceAsk) }
    }

    private var nameField: some View {
        TextField("topic/name", text: $newName)
            .textFieldStyle(.plain)
            .font(.ui(.callout))
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            #endif
            .frame(width: 170)
            .padding(.horizontal, 12)
            .padding(.vertical, Theme.tap)
            .background(Theme.inset, in: Capsule())
            .overlay(Capsule().stroke(!newClean.isEmpty && !newOk ? Theme.bad : Theme.rule))
            .accessibilityLabel("New project folder, as topic/name")
    }

    /// What was changed from its default, for the phone's Options button.
    private var changed: [String] {
        var out: [String] = []
        if !repo.isEmpty { out.append(repo.hasPrefix("folder:") ? repoLabel : repoLabel.split(separator: "/").last.map(String.init) ?? repoLabel) }
        if uncOn { out.append("Uncensored") } else if !vendor.isEmpty { out.append(Names.vendor(vendor, store.state)) }
        if !uncOn, !effort.isEmpty { out.append(Efforts.name(effort)) }
        if modeNow == "bypass" { out.append("Bypass") } else if mode != "smart" { out.append(Modes.askedLabel(mode)) }
        if !multiPick.isEmpty { out.append(multiPick.capitalized) }
        if !host.isEmpty { out.append(workers.first { $0.host == host }?.displayName ?? host) }
        if !cls.isEmpty { out.append(pretty(cls).capitalized) }
        if toolsPick != nil { out.append(toolsLabel) }
        return out
    }

    private func reset() {
        repo = ""; host = ""; cls = ""; vendor = ""; effort = ""; tools = "auto"; multi = ""; raceAsk = false
        savedMode = "smart"; unc = false
    }

    /// Starts spacious on Mac and compact on iPhone so the bottom-pinned box leaves room above the keyboard.
    #if os(macOS)
    private static let lines = 6...16
    #else
    private static let lines = 2...6
    #endif

    /// One tap to run on an abliterated model instead of the router's pick.
    @ViewBuilder private var uncSwitch: some View {
        if options {
            SwitchRow(title: "Uncensored", note: "Runs on an abliterated model", on: Binding(get: { uncOn }, set: { unc = $0 }))
        } else {
            uncChip
        }
    }

    private var uncChip: some View {
        Button { unc.toggle() } label: {
            HStack(spacing: 6) {
                Circle()
                    .strokeBorder(uncOn ? Theme.warn : Theme.faint, lineWidth: 1.5)
                    .background(Circle().fill(uncOn ? Theme.warn : .clear))
                    .frame(width: 8, height: 8)
                Text("Uncensored")
            }
            .font(.ui(.callout))
            .foregroundStyle(uncOn ? Theme.bg : Theme.text)
            .padding(.horizontal, 8)
            .padding(.vertical, Theme.tap)
            .background(uncOn ? Theme.text : Theme.text.opacity(uncOver ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
        .onPointer { uncOver = $0 }
        .accessibilityAddTraits(uncOn ? .isSelected : [])
        .help("Run on an uncensored (abliterated) model")
    }

    /// Where it goes: the Auto pick and why, no repo, or the new project's name.
    @ViewBuilder private var whereLine: some View {
        let (text, tint, live): (String?, Color, Bool) = {
            switch repo {
            case "none": return ("No repo: it works in a scratch folder and answers here.", Theme.faint, false)
            case let f where f.hasPrefix("folder:"): return ("Reads every project in \(f.dropFirst(7)) and changes none of them; the answer comes here.", Theme.faint, false)
            case "new": return (newOk ? "New private repo \(newClean), created in ~/projects and on GitHub." : "Name it topic/name, like sites/recipe-scaler.", Theme.faint, false)
            case "": break
            default: return (nil, Theme.faint, false)
            }
            if trimmed.isEmpty { return (nil, Theme.faint, false) }
            if let g = guess {
                let open = guessing.open // for the text a moment ago; the pick for what is there now is still to come
                let why = g.why.isEmpty ? "" : " · \(g.why)"
                let ask = !open && g.willAsk ? " · not sure, so it will ask you which project before it starts (or pick one)" : ""
                let line = g.mode == "none" ? "No repo: it answers here\(why)\(ask)"
                    : g.mode == "new" ? "New project \(g.repo)\(why)\(ask)"
                    : g.mode == "folder" ? "Reads all of \(g.repo), changes nothing\(why)\(ask)"
                    : !(g.also ?? []).isEmpty ? "Changes \(g.projects) together\(why)\(ask.isEmpty && !g.sure && !open ? " · pick another if that's wrong" : ask)"
                    : "Goes to \(g.repo)\(why)\(ask.isEmpty && !g.sure && !open ? " · pick another if that's wrong" : ask)"
                return (line, open ? Theme.faint : g.sure ? Theme.ok : Theme.warn, open)
            }
            return (guessing.open ? "Picking a project…" : nil, Theme.faint, true)
        }()
        if let text {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Lamp(color: tint, live: live)
                Text(text).font(.ui(.callout)).foregroundStyle(Theme.muted)
            }
        }
    }

    /// Who would take it: the router's answer, or the choice that overrides it.
    @ViewBuilder private var route: some View {
        if let extra = runExtra {
            VStack(alignment: .leading, spacing: 6) {
                PatchLine(pick: Pick(vendor: runVendor, model: runModel ?? "", billing: nil))
                Text((uncAuto ? "Uncensored model\(cls.isEmpty ? "" : " for \(Kinds.name(cls).lowercased()) tasks"), picked in Settings. " : uncOn ? "Uncensored model. " : "") + (extra.cap.map {
                    "Paid per token: \(extra.spent.formatted(.currency(code: "USD"))) of \($0.formatted(.currency(code: "USD"))) used this month. Reviewed before it merges."
                } ?? "Runs on your own Mac, one task at a time. Reviewed before it merges."))
                    .font(.ui(.caption))
                    .foregroundStyle(Theme.muted)
            }
        } else if !uses.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                PatchLine(pick: Pick(vendor: "claude", model: "has your connectors", billing: nil))
                Text("Uses \(uses.joined(separator: ", ")): runs on Claude. It can read without asking; sending or changing anything asks you first\(modeNow == "bypass" ? " (not in bypass mode)" : "").")
                    .font(.ui(.caption))
                    .foregroundStyle(Theme.muted)
            }
        } else if !vendor.isEmpty {
            PatchLine(pick: Pick(vendor: vendor, model: model.isEmpty ? "picked by you" : model, billing: nil))
        } else if let plan {
            VStack(alignment: .leading, spacing: 6) {
                PatchLine(pick: plan.pick, reviewer: plan.reviewer)
                ForEach(plan.reasons, id: \.self) { Text($0).font(.ui(.caption)).foregroundStyle(Theme.muted) }
            }
        } else {
            Text("Switchboard gives it to whichever plan has quota to spare, and a second vendor reviews the work.")
                .font(.ui(.callout))
                .foregroundStyle(Theme.muted)
        }
    }

    private func menu<V: View>(_ title: String, _ icon: String, _ text: String, tint: Color = Theme.text, selection: Binding<String>, @ViewBuilder options: () -> V) -> some View {
        ChipMenu(title, icon: icon, text: text, tint: tint, selection: selection, options: options)
    }

    private func pretty(_ cls: String) -> String { cls.replacingOccurrences(of: "_", with: " ") }

    // MARK: Commands (Commands.swift; the dashboard's are in web/commands.js)

    private var commands: [Command] {
        var list = [Command(name: "btw", also: ["side", "sidechat"], says: "A quick question: it answers here and touches no project", icon: "bubble.left", takes: "question", must: true) {
            repo = "none"
            then($0)
        }]
        list += Command.modes(takes: "request") { savedMode = $0 == "auto" ? "smart" : $0; then($1) }
        list.append(Command(name: "project", also: ["repo"], says: "Pick the project", icon: "folder", takes: "name", must: true, choices: {
            [Command.Choice(value: "", label: "Auto project"), Command.Choice(value: "none", label: "No repo"), Command.Choice(value: "new", label: "New project…")]
                + (store.tasks?.repos ?? []).map { Command.Choice(value: $0, label: $0) } + folders.map { Command.Choice(value: "folder:\($0)", label: "All of \($0)") }
        }) { repo = $0 })
        list.append(Command(name: "model", says: "Pick who runs it and on which model", icon: "cpu", takes: "name", must: true, choices: { models }) { pick(model: $0) })
        if !efforts.isEmpty {
            list.append(Command(name: "effort", says: "How hard it thinks", icon: "dial.medium", takes: "level", must: true, choices: {
                ([""] + efforts).map { Command.Choice(value: $0, label: Efforts.name($0)) }
            }) { effort = $0 })
        }
        if multiOk {
            list.append(Command(name: "race", says: "Two agents each try it and a third picks the better one", icon: "flag.checkered", takes: "request") { multi = "race"; then($0) })
            list.append(Command(name: "split", says: "Break a big task into parts built side by side", icon: "square.split.2x1", takes: "request") { multi = "split"; then($0) })
        }
        return list + Command.panes(go)
    }

    /// Every vendor's models, as "vendor/model".
    private var models: [Command.Choice] {
        [Command.Choice(value: "", label: "Auto by quota")]
            + catalog.vendors.filter { !$0.extra }.flatMap { v in v.models.map { Command.Choice(value: "\(v.id)/\($0.id)", label: $0.id, note: Names.vendor(v.id, store.state)) } }
            + extras.flatMap { e in e.source.ordered.map { Command.Choice(value: "\(e.id)/\($0)", label: $0, note: e.source.name) } }
    }

    private func pick(model choice: String) {
        let parts = choice.split(separator: "/", maxSplits: 1).map(String.init)
        let who = parts.first ?? "", which = parts.count > 1 ? parts[1] : ""
        unc = false
        if who == vendor { model = which } else {
            modelNext = which
            vendor = who
        }
    }

    /// A choice for the task, then off it goes when the request came with it.
    private func then(_ text: String) {
        guard !text.isEmpty else { return }
        prompt = text
        submit()
    }

    private func take(_ item: Suggester.Item) {
        suggest.take(item, in: $prompt)
        typing = true
    }

    private func submit() {
        guard !busy else { return }
        // Sent while it was being dictated: lock the button right away, wait for the last words, then send.
        if Dictation.shared.busy {
            busy = true
            Task {
                await Dictation.shared.finish()
                busy = false
                submit()
            }
            return
        }
        switch Slash.run($prompt, Slash.open(commands, store.prompts)) {
        case .ran: problem = nil
        case .stuck(let why): problem = why
        case .no: if ready { Task { await run() } }
        }
    }

    private func run() async {
        guard !busy else { return } // pressed twice while the last dictated words were on their way
        busy = true
        defer { busy = false }
        do {
            let picked: Any
            if let pick = toolsPick { picked = pick.isEmpty ? "none" as Any : pick as Any } else { picked = "auto" }
            var options = Multi.body(multiPick, ask: raceAsk)
            if !host.isEmpty { options["host"] = host }
            let made = try await store.submit(repo: repo == "new" ? "new:" + newClean : repo, prompt: typed, cls: cls, vendor: runVendor, model: runModel,
                                              effort: efforts.contains(effort) ? effort : nil, uncensored: uncAuto, mode: mode, tools: picked, attachments: uploads.ids, extra: options)
            prompt = ""
            multi = ""
            raceAsk = false
            Drafts.set("", for: Drafts.new)
            uploads.clear()
            repo = ""
            host = ""
            newName = ""
            plan = nil
            smart = nil
            problem = nil
            // An older daemon doesn't say which task it made: the newest one is it.
            if let id = made ?? store.tasks?.tasks.map(\.id).max() { go(.task(id)) }
        } catch let e as URLError {
            problem = SBNet.unreachable(e)
        } catch {
            problem = error.localizedDescription
        }
    }
}
