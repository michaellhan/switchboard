import SwiftUI
import WebKit

/// Sharing one conversation as a public, read-only page: first the page exactly as it would be published, then
/// Publish, then the link. For a conversation that is already shared: the link, Publish again when it has
/// changed since, and Unshare.
struct ShareSheet: View {
    @EnvironmentObject var store: Store
    @Environment(\.dismiss) private var dismiss
    let task: Int
    @ObservedObject var panel: InsightPanel
    @State private var draft: ShareDraft?
    /// Set once this sheet has published: the page that is now public.
    @State private var live: SharedPage?
    @State private var problem: String?
    @State private var busy = false
    @State private var asking = false
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let live {
                published(live)
            } else if let d = draft {
                preview(d)
            } else {
                Text("Share this conversation").font(.ui(.title3).weight(.semibold))
                if let problem {
                    Text(problem).font(.ui(.callout)).foregroundStyle(Theme.bad).fixedSize(horizontal: false, vertical: true)
                } else {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Making the page…").font(.ui(.callout)).foregroundStyle(Theme.muted)
                    }
                }
                Spacer(minLength: 0)
                HStack { Spacer(); Button("Close") { dismiss() }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction) }
            }
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Theme.bg)
        .task { await load() }
        .confirmationDialog("Take this page down?", isPresented: $asking, titleVisibility: .visible) {
            Button("Unshare", role: .destructive) { unshare() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The link will stop working.")
        }
    }

    // MARK: Before publishing

    @ViewBuilder private func preview(_ d: ShareDraft) -> some View {
        let was = d.shared
        Text(was == nil ? "Share this conversation" : "Shared page").font(.ui(.title3).weight(.semibold))
        if let was {
            link(was)
            note(d.same
                ? "The public page matches the conversation as it is now."
                : "The conversation has changed since it was shared. Publish again to update the page; the link stays the same.")
        } else {
            note("This makes one read-only page with this conversation, its result and its changes. Anyone with the link can read it; search engines are told not to list it. Everything else in Switchboard stays private.")
        }
        if !d.notes.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(d.notes, id: \.self) { n in
                    HStack(alignment: .top, spacing: 8) {
                        Circle().fill(Theme.muted).frame(width: 4, height: 4).padding(.top, 7)
                        Text(n).font(.ui(.callout)).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        note("\(was != nil && d.same ? "What is public" : "Exactly what will be public") (\(Self.size(d.bytes))). Read it through before you publish.")
        SnapshotPreview(html: d.html)
            .frame(maxWidth: .infinity, minHeight: 180, maxHeight: .infinity)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.rule))
            .accessibilityLabel("Preview of the shared page")
        note(d.place)
        if let problem {
            Text(problem).font(.ui(.callout)).foregroundStyle(Theme.bad).fixedSize(horizontal: false, vertical: true)
        }
        HStack(spacing: 8) {
            if was != nil {
                Button("Unshare") { asking = true }.buttonStyle(QuietButton(tint: Theme.bad)).disabled(busy)
            }
            Spacer(minLength: 8)
            if was != nil, d.same {
                Button("Done") { dismiss() }.buttonStyle(InkButton()).keyboardShortcut(.cancelAction)
            } else {
                Button("Cancel") { dismiss() }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction)
                Button(busy ? "Publishing…" : was == nil ? "Publish" : "Publish again") { publish(d) }
                    .buttonStyle(InkButton())
                    .disabled(busy)
            }
        }
    }

    // MARK: After

    @ViewBuilder private func published(_ s: SharedPage) -> some View {
        Text(s.test ? "Written, not published" : "Shared").font(.ui(.title3).weight(.semibold))
        link(s)
        if let n = s.note, !n.isEmpty { note(n) }
        if let problem {
            Text(problem).font(.ui(.callout)).foregroundStyle(Theme.bad).fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
        HStack(spacing: 8) {
            Button("Unshare") { asking = true }.buttonStyle(QuietButton(tint: Theme.bad)).disabled(busy)
            Spacer(minLength: 8)
            Button("Done") { dismiss() }.buttonStyle(InkButton()).keyboardShortcut(.cancelAction)
        }
    }

    /// The page's address, with Copy and Open. In test mode there is no address to give.
    @ViewBuilder private func link(_ s: SharedPage) -> some View {
        if let url = s.link {
            VStack(alignment: .leading, spacing: 8) {
                Text(url.absoluteString)
                    .font(.ui(12.5, design: .monospaced))
                    .textSelection(.enabled)
                    .lineLimit(2)
                    .truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: 8) {
                    Button(copied ? "Copied" : "Copy link") {
                        Clipboard.copy(url.absoluteString)
                        copied = true
                    }
                    .buttonStyle(QuietButton())
                    Link("Open", destination: url).buttonStyle(QuietButton())
                }
            }
            .card(padding: 12)
        } else {
            note("Test mode: nothing is on the web. The page was written to a folder on the Mac that runs switchboard.")
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.ui(.callout)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
    }

    private static func size(_ bytes: Double) -> String {
        bytes < 1024 * 1024 ? "\(max(1, Int((bytes / 1024).rounded()))) KB" : String(format: "%.1f MB", bytes / 1024 / 1024)
    }

    // MARK: Doing things

    private func load() async {
        do {
            draft = try await store.shareDraft(task)
            panel.shared = draft?.shared
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }

    private func publish(_ d: ShareDraft) {
        busy = true
        Task {
            do {
                let s = try await store.publish(task, hash: d.hash)
                live = s
                panel.shared = s
                problem = nil
            } catch {
                problem = error.localizedDescription
            }
            busy = false
        }
    }

    private func unshare() {
        guard let slug = live?.slug ?? draft?.shared?.slug ?? panel.shared?.slug else { return }
        busy = true
        Task {
            do {
                _ = try await store.unshare(slug)
                panel.shared = nil
                dismiss()
            } catch {
                problem = error.localizedDescription
            }
            busy = false
        }
    }
}

/// The page as a browser shows it, shut in: no scripts, nothing kept, and no link is followed.
private struct SnapshotPreview {
    let html: String

    final class Guard: NSObject, WKNavigationDelegate {
        var shown = ""

        // Only the page itself is loaded; a press on a link inside it goes nowhere.
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
            navigationAction.navigationType == .other ? .allow : .cancel
        }
    }

    func makeCoordinator() -> Guard { Guard() }

    @MainActor func make(_ guardian: Guard) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.defaultWebpagePreferences.allowsContentJavaScript = false
        cfg.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: cfg)
        view.navigationDelegate = guardian
        show(in: view, guardian)
        return view
    }

    @MainActor func show(in view: WKWebView, _ guardian: Guard) {
        guard guardian.shown != html else { return }
        guardian.shown = html
        view.loadHTMLString(html, baseURL: nil)
    }
}

#if os(macOS)
extension SnapshotPreview: NSViewRepresentable {
    func makeNSView(context: Context) -> WKWebView { make(context.coordinator) }
    func updateNSView(_ view: WKWebView, context: Context) { show(in: view, context.coordinator) }
}
#else
extension SnapshotPreview: UIViewRepresentable {
    func makeUIView(context: Context) -> WKWebView { make(context.coordinator) }
    func updateUIView(_ view: WKWebView, context: Context) { show(in: view, context.coordinator) }
}
#endif
