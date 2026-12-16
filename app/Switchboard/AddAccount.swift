import AuthenticationServices
import SwiftUI

// "Add account" on a vendor's card in Quota: signs another Claude or Codex account in, from this device. A worker runs
// the CLI's own sign-in (src/signin.ts); this shows its page and passes the one-time code along. Claude is signed in
// once for every machine, Codex on each. The page opens in a private window, so the account the browser already has isn't picked by itself.

struct SignInJob: Decodable {
    let id: String
    let host: String
    let vendor: String
    let name: String
    let state: String        // waiting | open | checking | done | failed
    let url: String?
    let userCode: String?
    let message: String?
    /// Other Macs that could use this account and aren't signed in to it yet.
    let also: [String]
    /// One sign-in for every machine, and which those are.
    let shared: Bool?
    let reach: [String]?
    var live: Bool { state != "done" && state != "failed" }
}

struct AddAccountSheet: View {
    @EnvironmentObject var store: Store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.webAuthenticationSession) private var web
    let vendor: String

    @State private var host = ""
    @State private var name = ""
    @State private var typed = false
    @State private var job: SignInJob?
    @State private var code = ""
    @State private var busy = false
    @State private var problem: String?
    @State private var copied: String?

    private static let path = "/api/accounts/signin"
    private var brand: String { Names.vendors[vendor] ?? vendor }
    private var site: String { vendor == "codex" ? "ChatGPT" : "Claude" }
    /// account → the Macs signed in to it.
    private var signed: [String: [String]] { store.state?.accountHosts?[vendor] ?? [:] }
    private var macs: [String] { signed["main"] ?? [] }
    /// Accounts another Mac has and the picked one lacks: the likeliest to add here.
    private var missing: [String] {
        signed.keys.filter { name in name != "main" && (everywhere ? macs : [host]).contains { !(signed[name]?.contains($0) ?? false) } }.sorted()
    }
    private var everywhere: Bool { vendor == "claude" }
    private func list(_ a: [String]) -> String { ListFormatter.localizedString(byJoining: a) }

    var body: some View {
        VStack(spacing: 0) {
            Text(job.map { "\(brand) “\($0.name)”" + ($0.shared == true ? "" : " on \($0.host)") } ?? "Add a \(brand) account")
                .font(.ui(.headline))
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 12)
            Rectangle().fill(Theme.rule).frame(height: 1)
            ScrollView {
                VStack(alignment: .leading, spacing: 16) { step }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(20)
            }
            Rectangle().fill(Theme.rule).frame(height: 1)
            HStack(spacing: 10) {
                if let problem {
                    Text(problem).font(.ui(.caption)).foregroundStyle(Theme.bad).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                foot
            }
            .padding(.horizontal, 20).padding(.vertical, 12)
        }
        .background(Theme.bg)
        .tint(Theme.text)
        #if os(macOS)
        .frame(width: 460, height: 400)
        #else
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        #endif
        .interactiveDismissDisabled(job?.live ?? false)
        .onAppear {
            if host.isEmpty { host = macs.first(where: online) ?? macs.first ?? "" }
            suggest()
        }
        .onChange(of: host) { suggest() }
        .task(id: job?.id) { await follow() }
        .onDisappear { if let job, job.live { let store = store; Task { _ = try? await store.request("\(Self.path)/\(job.id)/cancel", method: "POST", body: [:]) as SignInJob } } }
    }

    // MARK: Steps

    @ViewBuilder private var step: some View {
        switch job?.state {
        case nil: ask
        case "waiting": waiting("Starting the sign-in on \(job?.host ?? ""). This takes a few seconds.")
        case "checking": waiting("Checking the code…")
        case "done":
            Text("Signed in. \(brand) tasks on \(list(job?.reach ?? [job?.host ?? ""])) now go to whichever account has the most room.").font(.ui(.callout))
            if job?.shared == true {
                Text("The other machines get it within a minute. It lasts a year.").autoHint()
            } else if let also = job?.also, !also.isEmpty {
                Text("To use it for tasks on \(also.joined(separator: " and ")) too, sign it in there as well.").autoHint()
            }
        case "failed": Text(AutoText.sentence(job?.message ?? "The sign-in failed")).font(.ui(.callout))
        default: if vendor == "codex" { codexSteps } else { claudeSteps }
        }
    }

    @ViewBuilder private var ask: some View {
        if macs.isEmpty {
            Text("No Mac with \(brand) is online right now.").font(.ui(.callout))
        } else {
            if !everywhere { AutoGroup("Mac") {
                HStack(spacing: 4) {
                    ForEach(macs, id: \.self) { m in
                        Button { host = m } label: {
                            Text(online(m) ? m : "\(m) (offline)")
                                .font(.ui(.callout).weight(host == m ? .medium : .regular))
                                .foregroundStyle(host == m ? Theme.text : Theme.muted)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, Theme.tap)
                                .background(host == m ? Theme.surface : .clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(host == m ? Theme.rule : .clear))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!online(m))
                        .accessibilityAddTraits(host == m ? .isSelected : [])
                    }
                }
                .padding(3)
                .background(Theme.inset, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.rule))
            } }
            AutoGroup("Name") {
                TextField("second", text: Binding(get: { name }, set: { if $0 != name { typed = true }; name = $0 }))
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                    .autoField()
                    .onSubmit { start(on: host) }
                if everywhere {
                    Text("Sign in once and \(list(macs)) can all use it. " + (missing.first.map { "“\($0)” is only on \(list(signed[$0] ?? [])) so far; keep the name for the same account." } ?? "The name is a label only you see.")).autoHint()
                } else if let m = missing.first, let on = signed[m] {
                    Text("“\(m)” is signed in on \(on.joined(separator: " and ")). Keep the same name for the same account.").autoHint()
                } else {
                    Text("A label only you see. Use the same name for this account on every Mac.").autoHint()
                }
            }
        }
    }

    @ViewBuilder private var claudeSteps: some View {
        AutoGroup("1. Sign in") { link }
        AutoGroup("2. Paste the code it gives you") {
            TextField("Code", text: $code)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .autoField()
                .onSubmit { finish() }
        }
    }

    @ViewBuilder private var codexSteps: some View {
        AutoGroup("1. Copy this code") {
            HStack(spacing: 12) {
                Text(job?.userCode ?? "").font(.ui(.title2).monospaced().weight(.semibold)).textSelection(.enabled)
                Button(copied == "code" ? "Copied" : "Copy code") { copy(job?.userCode, "code") }.buttonStyle(QuietButton())
            }
        }
        AutoGroup("2. Sign in and enter it") {
            link
            Text("If ChatGPT says device codes are off, turn them on in its Settings, under Security, then try again.").autoHint()
        }
        waiting("Waiting for you to finish there.")
    }

    @ViewBuilder private var link: some View {
        HStack(spacing: 8) {
            Button("Open \(site) sign-in") { openPage() }.buttonStyle(InkButton())
            Button(copied == "link" ? "Copied" : "Copy link") { copy(job?.url, "link") }.buttonStyle(QuietButton())
        }
        Text(vendor == "codex" ? "Sign in as the account you're adding, not the one you already use."
             : "Sign in as the account you're adding, not the one you already use. Copy the code at the end, then close the page.").autoHint()
    }

    private func waiting(_ text: String) -> some View {
        HStack(spacing: 10) {
            ProgressView().controlSize(.small)
            Text(text).font(.ui(.callout)).fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder private var foot: some View {
        switch job?.state {
        case nil:
            Button(macs.isEmpty ? "Close" : "Cancel") { dismiss() }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction)
            if !macs.isEmpty {
                Button("Continue") { start(on: host) }.buttonStyle(InkButton())
                    .disabled(busy || host.isEmpty || !online(host) || name.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        case "done":
            if let next = job?.also.first {
                Button("Done") { dismiss() }.buttonStyle(QuietButton())
                Button("Add it on \(next)") { start(on: next) }.buttonStyle(InkButton()).disabled(busy)
            } else {
                Button("Done") { dismiss() }.buttonStyle(InkButton()).keyboardShortcut(.defaultAction)
            }
        case "failed":
            Button("Close") { dismiss() }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction)
            Button("Try again") { start(on: job?.host ?? host) }.buttonStyle(InkButton()).disabled(busy)
        default:
            Button("Cancel") { dismiss() }.buttonStyle(QuietButton())
            if vendor == "claude", job?.state == "open" {
                Button("Finish") { finish() }.buttonStyle(InkButton()).disabled(busy || code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
    }

    // MARK: Doing it

    private func online(_ mac: String) -> Bool {
        guard let t = store.tasks, let w = t.workers.first(where: { $0.host == mac }) else { return true }
        return t.now - w.seenAt < 180
    }

    private func suggest() {
        guard !typed else { return }
        name = missing.first ?? ["second", "third", "fourth", "fifth", "sixth"].first { signed[$0] == nil } ?? ""
    }

    private func start(on mac: String) {
        guard !busy else { return }
        busy = true; problem = nil; code = ""
        let called = job?.name ?? name.trimmingCharacters(in: .whitespaces).lowercased()
        Task {
            defer { busy = false }
            do { job = try await store.request(Self.path, method: "POST", body: everywhere ? ["vendor": vendor, "name": called] : ["vendor": vendor, "host": mac, "name": called]) } catch { problem = AutoText.sentence(error.localizedDescription) }
        }
    }

    private func finish() {
        let pasted = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let id = job?.id, !busy, !pasted.isEmpty else { return }
        busy = true; problem = nil
        Task {
            defer { busy = false }
            do { job = try await store.request("\(Self.path)/\(id)/code", method: "POST", body: ["code": pasted]) } catch { problem = AutoText.sentence(error.localizedDescription) }
        }
    }

    /// Ask how it is going until it ends.
    private func follow() async {
        guard let id = job?.id else { return }
        var misses = 0
        while !Task.isCancelled, let now = job, now.id == id, now.live {
            try? await Task.sleep(for: .milliseconds(1200))
            guard !Task.isCancelled else { return }
            do {
                let next: SignInJob = try await store.request("\(Self.path)/\(id)")
                misses = 0
                if job?.id == id { job = next }
            } catch {
                misses += 1
                if misses > 20 { problem = AutoText.sentence(error.localizedDescription) }
            }
        }
        if job?.state == "done" { await store.refresh() }
    }

    private func openPage() {
        guard let url = job?.url.flatMap(URL.init(string:)), url.scheme == "https" else { return }
        if vendor == "codex" { copy(job?.userCode, "code") }
        // Nothing calls back: the page ends on a code, or on "you can close this". Closing it just throws.
        Task { _ = try? await web.authenticate(using: url, callbackURLScheme: "switchboard-signin", preferredBrowserSession: .ephemeral) }
    }

    private func copy(_ text: String?, _ what: String) {
        guard let text else { return }
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #else
        UIPasteboard.general.string = text
        #endif
        copied = what
        Task { try? await Task.sleep(for: .seconds(1.5)); if copied == what { copied = nil } }
    }
}
