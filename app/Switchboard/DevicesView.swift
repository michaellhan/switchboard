import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Add and configure devices (worker machines on Mac, Linux, WSL, Windows + client devices on phones, tablets and browsers).

private func copyString(_ s: String) {
    #if os(macOS)
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(s, forType: .string)
    #else
    UIPasteboard.general.string = s
    #endif
}

enum DeviceTags {
    static func platform(_ p: String?) -> String? {
        switch p {
        case "macos": return "Mac"
        case "linux": return "Linux"
        case "wsl": return "WSL"
        case "windows": return "Windows"
        case "ios": return "iPhone"
        case "ipados": return "iPad"
        default: return nil
        }
    }
}

struct DeviceBadge: View {
    let text: String
    var color: Color = Theme.muted

    var body: some View {
        Text(text)
            .font(.ui(.caption2).monospaced())
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Theme.inset, in: Capsule())
            .overlay(Capsule().stroke(Theme.rule, lineWidth: 1))
    }
}

struct AddDeviceSheet: View {
    @EnvironmentObject var store: Store
    @Environment(\.dismiss) private var dismiss

    enum Tab: String, CaseIterable { case worker = "Run tasks (Worker)", client = "Phone, tablet or browser" }
    enum PlatformChoice: String, CaseIterable { case mac = "Mac", server = "Linux server", linux = "Linux / WSL", windows = "Windows" }
    enum RoleChoice: String, CaseIterable { case auto = "Auto", personal = "Personal", server = "Server" }
    enum ClientMode: String, CaseIterable { case web = "Browser / Android / PC", app = "iPhone / iPad / Mac app" }

    var initialTab: Tab = .worker

    @State private var tab: Tab = .worker
    @State private var platform: PlatformChoice = .mac
    @State private var role: RoleChoice = .auto
    @State private var name = ""
    @State private var clientMode: ClientMode = .web

    @State private var workerJoin: JoinResp?
    @State private var clientJoin: JoinResp?
    @State private var status: JoinStatusResp?
    @State private var busy = false
    @State private var copied = false
    @State private var problem: String?

    private var activeCode: String? {
        tab == .worker ? workerJoin?.code : clientJoin?.code
    }

    var body: some View {
        VStack(spacing: 0) {
            Text("Add a device")
                .font(.ui(.headline))
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 12)
            Rectangle().fill(Theme.rule).frame(height: 1)
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Picker("", selection: $tab) {
                        ForEach(Tab.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()

                    if tab == .worker {
                        workerBody
                    } else {
                        clientBody
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20)
            }
            Rectangle().fill(Theme.rule).frame(height: 1)
            HStack(spacing: 10) {
                if let problem {
                    Text(problem).font(.ui(.caption)).foregroundStyle(Theme.bad).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                footerButtons
            }
            .padding(.horizontal, 20).padding(.vertical, 12)
        }
        .background(Theme.bg)
        .tint(Theme.text)
        #if os(macOS)
        .frame(width: 500, height: 520)
        #else
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        #endif
        .onAppear {
            tab = initialTab
            if tab == .client && clientJoin == nil { Task { await mintClient() } }
        }
        .onChange(of: tab) {
            problem = nil
            status = nil
            if tab == .client && clientJoin == nil { Task { await mintClient() } }
        }
        .onChange(of: platform) { workerJoin = nil; status = nil }
        .onChange(of: role) { workerJoin = nil; status = nil }
        .task(id: activeCode) { await pollActive() }
    }

    @ViewBuilder private var workerBody: some View {
        SectionLabel("Device type")
        Picker("Device type", selection: $platform) {
            ForEach(PlatformChoice.allCases, id: \.self) { Text($0.rawValue).tag($0) }
        }
        .pickerStyle(.segmented)
        .labelsHidden()

        SectionLabel("Name (optional)")
        TextField("e.g. studio, vps-2, desktop", text: $name)
            .textFieldStyle(.plain)
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            #endif
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(Theme.inset, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Theme.rule))

        SectionLabel("Role")
        Picker("Role", selection: $role) {
            ForEach(RoleChoice.allCases, id: \.self) { Text($0.rawValue).tag($0) }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        Text("Servers run coding tasks first so your laptop stays quiet. Personal devices handle local tasks or anything you send to them by name.")
            .font(.ui(.caption))
            .foregroundStyle(Theme.muted)
            .fixedSize(horizontal: false, vertical: true)

        if let join = workerJoin, let cmd = platform == .windows ? join.winCommand : join.unixCommand {
            SectionLabel(platform == .windows ? "Run in PowerShell on the Windows PC" : "Run in Terminal on the new device")
            HStack(alignment: .top, spacing: 8) {
                Text(cmd)
                    .font(.ui(.caption).monospaced())
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button(copied ? "Copied" : "Copy") {
                    copyString(cmd)
                    copied = true
                    Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                }
                .buttonStyle(QuietButton())
            }
            .padding(10)
            .background(Theme.inset, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.rule))

            statusView(kind: "worker")
        }
    }

    @ViewBuilder private var clientBody: some View {
        SectionLabel("Connect with")
        Picker("Connect with", selection: $clientMode) {
            ForEach(ClientMode.allCases, id: \.self) { Text($0.rawValue).tag($0) }
        }
        .pickerStyle(.segmented)
        .labelsHidden()

        if let join = clientJoin, let link = clientMode == .web ? join.webUrl : join.appUrl {
            VStack(spacing: 12) {
                if let img = SettingsView.qr(link) {
                    img.interpolation(.none).resizable().scaledToFit().frame(maxWidth: 200)
                        .padding(10)
                        .background(.white, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                HStack(spacing: 8) {
                    Button(copied ? "Copied" : "Copy link") {
                        copyString(link)
                        copied = true
                        Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                    }
                    .buttonStyle(QuietButton())
                    Button("New code") { Task { await mintClient() } }
                        .buttonStyle(QuietButton())
                        .disabled(busy)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 4)

            Text(clientMode == .web
                ? "Scan on Android, Windows, Linux or another device on your Tailscale network to sign in with one tap. Install it to your home screen from the browser menu."
                : "Scan with the camera on an iPhone or iPad, or open the link on another Mac with the Switchboard app.")
                .font(.ui(.caption))
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)

            statusView(kind: "client")
        } else {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Creating a one-time pairing code…").font(.ui(.callout)).foregroundStyle(Theme.muted)
            }
        }
    }

    @ViewBuilder private func statusView(kind: String) -> some View {
        if let st = status {
            if kind == "worker" && st.connected {
                HStack(spacing: 8) {
                    Lamp(color: Theme.ok)
                    Text("Connected! \(st.host ?? "Your device") is online and ready for tasks.").font(.ui(.callout)).foregroundStyle(Theme.ok)
                }
            } else if kind == "client" && st.redeemed {
                HStack(spacing: 8) {
                    Lamp(color: Theme.ok)
                    Text("Signed in! You can close this window or make another code.").font(.ui(.callout)).foregroundStyle(Theme.ok)
                }
            } else if st.redeemed && kind == "worker" {
                HStack(spacing: 8) {
                    Lamp(color: Theme.warn, live: true)
                    Text("Command started — installing and starting the worker…").font(.ui(.callout)).foregroundStyle(Theme.muted)
                }
            } else if st.expired {
                HStack(spacing: 8) {
                    Lamp(color: Theme.bad)
                    Text("This code expired. Create a fresh one to continue.").font(.ui(.callout)).foregroundStyle(Theme.bad)
                }
            } else {
                waitingLine(kind)
            }
        } else {
            waitingLine(kind)
        }
    }

    private func waitingLine(_ kind: String) -> some View {
        HStack(spacing: 8) {
            Lamp(color: Theme.warn, live: true)
            Text(kind == "worker" ? "Waiting for the new device to run the command…" : "Waiting for the device to scan or open the link…")
                .font(.ui(.callout)).foregroundStyle(Theme.muted)
        }
    }

    @ViewBuilder private var footerButtons: some View {
        if tab == .worker {
            if workerJoin != nil {
                Button("New link") { Task { await mintWorker() } }.buttonStyle(QuietButton()).disabled(busy)
                Button("Done") { dismiss() }.buttonStyle(InkButton())
            } else {
                Button("Cancel") { dismiss() }.buttonStyle(QuietButton())
                Button(busy ? "Creating…" : "Create setup command") { Task { await mintWorker() } }
                    .buttonStyle(InkButton())
                    .disabled(busy)
            }
        } else {
            Button("Done") { dismiss() }.buttonStyle(InkButton())
        }
    }

    private func mintWorker() async {
        busy = true; problem = nil
        defer { busy = false }
        let chosenRole: String? = switch role {
        case .personal: "personal"
        case .server: "server"
        case .auto: platform == .server ? "server" : (platform == .linux ? "personal" : nil)
        }
        do {
            workerJoin = try await store.createJoin(kind: "worker", name: name.trimmingCharacters(in: .whitespaces), role: chosenRole)
            status = nil
        } catch {
            problem = error is URLError ? "Turn Tailscale on to create a setup link." : error.localizedDescription
        }
    }

    private func mintClient() async {
        busy = true; problem = nil
        defer { busy = false }
        do {
            clientJoin = try await store.createJoin(kind: "client")
            status = nil
        } catch {
            problem = error is URLError ? "Turn Tailscale on to create a pairing code." : error.localizedDescription
        }
    }

    private func pollActive() async {
        guard let code = activeCode else { return }
        while !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(1500))
            if Task.isCancelled { return }
            guard let st = try? await store.joinStatus(code: code) else { return }
            status = st
            if st.connected || (st.kind == "client" && st.redeemed) || st.expired {
                if st.connected { await store.refresh() }
                return
            }
        }
    }
}

struct EditWorkerSheet: View {
    @EnvironmentObject var store: Store
    @Environment(\.dismiss) private var dismiss
    let worker: Worker

    enum RoleChoice: String, CaseIterable { case auto = "Auto", personal = "Personal", server = "Server" }

    @State private var label = ""
    @State private var aliases = ""
    @State private var role: RoleChoice = .auto
    @State private var home = false
    @State private var alwaysOn = false
    @State private var paused = false
    @State private var maxRunning = 2
    @State private var minFreeMem = 15
    @State private var confirmingRemove = false
    @State private var busy = false
    @State private var problem: String?

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text(worker.displayName).font(.ui(.headline))
                if let l = worker.label, !l.isEmpty {
                    Text(worker.host).font(.ui(.caption).monospaced()).foregroundStyle(Theme.muted)
                }
                Spacer()
            }
            .padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 12)
            Rectangle().fill(Theme.rule).frame(height: 1)

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    SectionLabel("Display name")
                    TextField(worker.host, text: $label)
                        .textFieldStyle(.plain)
                        .padding(.horizontal, 10).padding(.vertical, 8)
                        .background(Theme.inset, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Theme.rule))

                    SectionLabel("Nicknames for prompts")
                    TextField("e.g. studio, desktop, pc", text: $aliases)
                        .textFieldStyle(.plain)
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif
                        .padding(.horizontal, 10).padding(.vertical, 8)
                        .background(Theme.inset, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Theme.rule))
                    Text("Comma-separated words so saying \u{201C}run this on my studio\u{201D} routes here.")
                        .font(.ui(.caption)).foregroundStyle(Theme.muted)

                    SectionLabel("Role")
                    Picker("Role", selection: $role) {
                        ForEach(RoleChoice.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()

                    SectionLabel("Behavior")
                    Toggle("Home device (default for \u{201C}this Mac\u{201D} and personal data)", isOn: $home).font(.ui(.callout))
                    Toggle("Always-on for quick chats", isOn: $alwaysOn).font(.ui(.callout))
                    Toggle("Pause new tasks", isOn: $paused).font(.ui(.callout))

                    SectionLabel("Limits (applied live)")
                    Stepper("Max concurrent tasks: \(maxRunning)", value: $maxRunning, in: 1...16).font(.ui(.callout))
                    Stepper("Minimum free memory: \(minFreeMem)%", value: $minFreeMem, in: 5...80, step: 5).font(.ui(.callout))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20)
            }

            Rectangle().fill(Theme.rule).frame(height: 1)
            HStack(spacing: 10) {
                if confirmingRemove {
                    Button("Keep") { confirmingRemove = false }.buttonStyle(QuietButton())
                    Button("Remove it") { Task { await remove() } }.buttonStyle(InkButton()).disabled(busy)
                } else {
                    Button("Remove") { confirmingRemove = true }.buttonStyle(QuietButton()).foregroundStyle(Theme.bad)
                }
                Spacer(minLength: 8)
                if let problem {
                    Text(problem).font(.ui(.caption)).foregroundStyle(Theme.bad).lineLimit(2)
                }
                Button("Cancel") { dismiss() }.buttonStyle(QuietButton())
                Button(busy ? "Saving…" : "Save") { Task { await save() } }.buttonStyle(InkButton()).disabled(busy)
            }
            .padding(.horizontal, 20).padding(.vertical, 12)
        }
        .background(Theme.bg)
        .tint(Theme.text)
        #if os(macOS)
        .frame(width: 480, height: 540)
        #else
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        #endif
        .onAppear {
            label = worker.label ?? ""
            aliases = (worker.aliases ?? []).joined(separator: ", ")
            role = worker.roleOverride == "server" ? .server : (worker.roleOverride == "personal" ? .personal : .auto)
            home = worker.home ?? false
            alwaysOn = worker.alwaysOn ?? false
            paused = worker.paused ?? false
            maxRunning = worker.limits?.maxRunning ?? worker.maxRunning ?? 2
            minFreeMem = worker.limits?.minFreeMem ?? 15
        }
    }

    private func save() async {
        busy = true; problem = nil
        defer { busy = false }
        let aliasList = aliases.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        var body: [String: Any] = [
            "aliases": aliasList,
            "home": home,
            "alwaysOn": alwaysOn,
            "paused": paused,
            "maxRunning": maxRunning,
            "minFreeMem": minFreeMem,
        ]
        let trimmed = label.trimmingCharacters(in: .whitespaces)
        body["label"] = trimmed.isEmpty ? NSNull() : trimmed
        body["role"] = role == .auto ? NSNull() : (role == .server ? "server" : "personal")
        do {
            try await store.updateWorker(host: worker.host, body: body)
            dismiss()
        } catch {
            problem = error.localizedDescription
        }
    }

    private func remove() async {
        busy = true; problem = nil
        defer { busy = false }
        do {
            try await store.removeWorker(host: worker.host)
            dismiss()
        } catch {
            problem = error.localizedDescription
        }
    }
}
