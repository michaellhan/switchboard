import CoreImage.CIFilterBuiltins
import SwiftUI

struct SettingsView: View {
    @EnvironmentObject var store: Store
    @Environment(\.horizontalSizeClass) private var width
    @ObservedObject private var notifier = Notifier.shared
    @ObservedObject private var push = PushCenter.shared
    @State private var server = ""
    @State private var token = ""
    @State private var showPair = false
    @State private var addDeviceTab: AddDeviceSheet.Tab?
    @State private var promptProblem: String?

    private var compact: Bool { width == .compact }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: compact ? 16 : 24) {
                if !compact {
                    Text("Settings").font(.ui(.title2).weight(.semibold))
                }

                VStack(alignment: .leading, spacing: 11) {
                    HStack(spacing: 9) {
                        IconBadge(systemName: "server.rack", color: statusColor, size: 28)
                        SectionLabel("Server")
                        Spacer()
                        StatusPill(text: status, color: statusColor, live: store.configured && store.state == nil && store.error == nil)
                    }
                    TextField("http://your-mac:7788", text: $server)
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        .keyboardType(.URL)
                        #endif
                        .field()
                    SecureField("Token", text: $token).field()
                    HStack(spacing: 12) {
                        Button("Save") { store.save(server: server, token: token) }
                            .buttonStyle(InkButton())
                            .disabled(URL(string: server.trimmingCharacters(in: .whitespaces))?.host == nil)
                    }
                    Text(store.fromThisMac
                        ? "Using this Mac's switchboard settings (~/.switchboard/client.json)."
                        : "The address of the Mac that runs the switchboard daemon, and the token from its ~/.switchboard/daemon.env. Both devices need to be on the same Tailscale network to set this up.")
                        .font(.ui(.caption))
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    if store.configured, !isLocalDaemon { DoorRow() }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .card()

                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 9) {
                        IconBadge(systemName: "bell.badge", color: notifier.on ? Theme.ok : Theme.muted, size: 28)
                        SectionLabel("Notifications")
                    }
                    Toggle(isOn: Binding(get: { notifier.on }, set: { on in Task { await notifier.set(on) } })) {
                        Text("Notify me when a task finishes or needs approval").font(.ui(.callout))
                    }
                    .tint(Theme.text)
                    #if os(macOS)
                    .toggleStyle(.switch)
                    .controlSize(.small)
                    #endif
                    Text(notifier.refused
                        ? "Notifications are turned off for Switchboard. Allow them in the system's Settings, under Notifications, then switch this on."
                        : push.phase == .on ? "Sent to this device even when Switchboard is closed. A request for an OK can be allowed or denied from the notification."
                        : "Only while Switchboard is open and another app is in front. Nothing is sent when it is closed.")
                        .font(.ui(.caption))
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    if notifier.on { PushRow() }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .card()

                #if os(macOS)
                MenuBarSetting()
                #endif
                DoorDevices()

                if store.configured, !store.prompts.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        SectionLabel("Saved prompts")
                        Text("In a composer, the / button puts one in. Save a new one there with \u{201C}Save current as…\u{201D}.")
                            .font(.ui(.caption))
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                        VStack(spacing: 0) {
                            ForEach(store.prompts) { p in
                                HStack(alignment: .firstTextBaseline, spacing: 10) {
                                    Text("/" + p.name).font(.ui(.callout).weight(.medium)).lineLimit(1).layoutPriority(1)
                                    Text(p.text).font(.ui(.callout)).foregroundStyle(Theme.muted).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                                    Button {
                                        Task {
                                            do { try await store.deletePrompt(p.id); promptProblem = nil } catch { promptProblem = error.localizedDescription }
                                        }
                                    } label: {
                                        Image(systemName: "trash").font(.ui(11, weight: .medium))
                                    }
                                    .buttonStyle(GhostButton())
                                    .accessibilityLabel("Delete the saved prompt \(p.name)")
                                }
                                .padding(.vertical, 2)
                                if p.id != store.prompts.last?.id { Rectangle().fill(Theme.rule).frame(height: 1) }
                            }
                        }
                        if let promptProblem {
                            Text(promptProblem).font(.ui(.caption)).foregroundStyle(Theme.bad)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .card()
                }

                if let u = store.state?.uncensored, !u.options.isEmpty {
                    UncensoredSettings(u: u)
                }

                if store.configured { InsightSettings() }

                if store.configured {
                    VStack(alignment: .leading, spacing: 11) {
                        HStack(spacing: 9) {
                            IconBadge(systemName: "qrcode", color: Theme.text, size: 28)
                            SectionLabel("Add another device")
                        }
                        Text("Pair another phone, tablet, Mac or browser with a one-time QR code, or get a one-line setup command for a new Mac, Linux server, WSL or Windows worker.")
                            .font(.ui(.caption))
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                        if compact {
                            VStack(spacing: 8) {
                                Button { addDeviceTab = .client } label: {
                                    Label("Pair phone, tablet or browser", systemImage: "iphone.and.arrow.forward")
                                        .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(InkButton())
                                Button { addDeviceTab = .worker } label: {
                                    Label("Add worker machine", systemImage: "desktopcomputer")
                                        .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(QuietButton())
                            }
                        } else {
                            HStack(spacing: 8) {
                                Button("Pair phone, tablet or browser") { addDeviceTab = .client }
                                    .buttonStyle(InkButton())
                                Button("Add worker machine") { addDeviceTab = .worker }
                                    .buttonStyle(QuietButton())
                            }
                        }
                        Button(showPair ? "Hide direct pairing code" : "Show direct pairing code (contains token)") { showPair.toggle() }
                            .buttonStyle(GhostButton())
                            .font(.ui(.caption))
                        if showPair, let link = store.pairLink, let code = Self.qr(link) {
                            code.interpolation(.none).resizable().scaledToFit().frame(maxWidth: 220)
                                .padding(10)
                                .background(.white, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .card()
                }
            }
            .frame(maxWidth: 580, alignment: .leading)
            .padding(.horizontal, compact ? 16 : 24)
            .padding(.vertical, compact ? 14 : 24)
            .frame(maxWidth: .infinity)
        }
        .background(Theme.bg)
        .navigationTitle("Settings")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.large)
        #endif
        .onAppear { server = store.server; token = store.token }
        .task { await store.loadPrompts() }
        .onChange(of: store.server) { server = store.server; token = store.token }
        .sheet(isPresented: Binding(get: { addDeviceTab != nil }, set: { if !$0 { addDeviceTab = nil } })) {
            AddDeviceSheet(initialTab: addDeviceTab ?? .client)
        }
    }

    private var isLocalDaemon: Bool {
        guard let h = URL(string: store.server)?.host else { return false }
        return h == "127.0.0.1" || h == "localhost" || h == "::1"
    }

    private var status: String {
        if !store.configured { return store.error ?? "Not set up" }
        if let e = store.error { return e }
        return store.state == nil ? "Connecting…" : "Connected"
    }

    private var statusColor: Color {
        if !store.configured { return Theme.faint }
        if store.error != nil { return Theme.bad }
        return store.state == nil ? Theme.warn : Theme.ok
    }

    static func qr(_ text: String) -> Image? {
        let f = CIFilter.qrCodeGenerator()
        f.message = Data(text.utf8)
        f.correctionLevel = "M"
        guard let out = f.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)),
              let cg = CIContext().createCGImage(out, from: out.extent)
        else { return nil }
        return Image(decorative: cg, scale: 1)
    }
}

private extension View {
    func field() -> some View {
        self.textFieldStyle(.plain)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(Theme.inset, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.rule))
    }
}


/// Task kinds as people say them.
enum Kinds {
    static let names = ["quick_edit": "Quick edit", "long_build": "Long build", "ui": "UI", "ui_browser": "UI with a browser", "ios": "iOS"]
    static func name(_ k: String) -> String { names[k] ?? k.replacingOccurrences(of: "_", with: " ").capitalized }
}

/// Which model the Uncensored switch runs on when its menu is on Auto by kind: one default, and a smarter (or
/// cheaper) model for some kinds of task. Kept on the daemon, so the dashboard and every device share it.
struct UncensoredSettings: View {
    @EnvironmentObject var store: Store
    let u: UncensoredModels
    @State private var problem: String?

    private var def: String { u.chosen ?? u.fallback?.key ?? "" }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionLabel("Uncensored models")
            Text("What the Uncensored switch runs on when its model is set to Auto by kind. Pick a smarter model for the kinds of task that need one.")
                .font(.ui(.caption))
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            row("Default", selection: def, none: nil) { save(default: $0, byKind: u.byKind ?? [:]) }
                .fontWeight(.medium)
            ForEach(u.kinds ?? [], id: \.self) { kind in
                row(Kinds.name(kind), selection: u.byKind?[kind] ?? "", none: "Same as default") { pick in
                    var by = u.byKind ?? [:]
                    by[kind] = pick.isEmpty ? nil : pick
                    save(default: u.chosen, byKind: by)
                }
            }
            if let problem { Text(problem).font(.ui(.caption)).foregroundStyle(Theme.bad) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }

    private func row(_ title: String, selection: String, none: String?, set: @escaping (String) -> Void) -> some View {
        HStack {
            Text(title).font(.ui(.callout))
            Spacer(minLength: 12)
            Picker(title, selection: Binding(get: { selection }, set: set)) {
                if let none { Text(none).tag("") }
                ForEach(u.options, id: \.key) { Text($0.vendor == "local" ? "\($0.model) (this Mac)" : $0.model).tag($0.key) }
            }
            .labelsHidden()
            .pickerStyle(.menu)
            .frame(maxWidth: 320)
        }
    }

    private func save(default def: String?, byKind: [String: String]) {
        Task {
            do { try await store.setUncensored(default: def, byKind: byKind); problem = nil }
            catch { problem = error.localizedDescription }
        }
    }
}
