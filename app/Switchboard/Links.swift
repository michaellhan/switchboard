import SwiftUI

// Links read for the agent. When a prompt or a message has links in it, the worker reads the pages before the
// agent's turn (src/links.ts) and tells the daemon each page's title. Here each one is a small chip under the
// message that linked to it: the title and where it is from. A chip opens the page itself.

/// A page the worker read: one of `GET /api/links?task=<id>`.
struct PageLink: Decodable, Identifiable, Equatable {
    let url: String
    let ok: Bool
    let title: String
    let host: String
    /// "page", "github", "pdf", "image" or "text".
    let kind: String

    var id: String { url }
    var name: String { title.isEmpty ? (host.isEmpty ? url : host) : title }
    /// Where it is from, when the name doesn't already say so.
    var from: String? { title.isEmpty || host.isEmpty || title == host ? nil : host }
    var icon: String { kind == "pdf" ? "doc" : kind == "image" ? "photo" : "link" }

    enum CodingKeys: String, CodingKey { case url, ok, title, host, kind }

    init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        url = (try? c.decode(String.self, forKey: .url)) ?? ""
        ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        title = (try? c.decode(String.self, forKey: .title)) ?? ""
        host = (try? c.decode(String.self, forKey: .host)) ?? ""
        kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
    }
}

private struct PageLinks: Decodable {
    let links: [PageLink]
}

/// The pages read for each task that has been opened, kept while the app runs.
@MainActor
final class LinkBook: ObservableObject {
    static let shared = LinkBook()

    @Published private(set) var links: [Int: [PageLink]] = [:]
    /// What each task's log looked like when its links were last asked for.
    private var asked: [Int: Int] = [:]

    /// The pages `text` links to, in the order they were read.
    func links(task: Int, in text: String) -> [PageLink] {
        (links[task] ?? []).filter { text.contains($0.url) }
    }

    /// Ask for a task's links again when its log has grown: a page is read just before a line about it lands there.
    func want(task: Int, stamp: Int, store: Store) {
        guard asked[task] != stamp else { return }
        asked[task] = stamp
        Task {
            do {
                let got: PageLinks = try await store.request("/api/links?task=\(task)")
                let read = got.links.filter { $0.ok && $0.url.lowercased().hasPrefix("http") && URL(string: $0.url) != nil }
                if links[task] != read { links[task] = read }
            } catch {
                // Asked again on the next change. An older daemon has no such route; then there are no chips.
                asked[task] = nil
            }
        }
    }
}

/// The chips for the links in one message, under it.
private struct LinkChips: ViewModifier {
    @EnvironmentObject var store: Store
    @ObservedObject private var book = LinkBook.shared
    let task: Int
    let text: String
    let stamp: Int
    let width: CGFloat

    func body(content: Content) -> some View {
        let links = book.links(task: task, in: text)
        VStack(alignment: .trailing, spacing: 6) {
            content
            if !links.isEmpty {
                Flow(spacing: 6, lineSpacing: 6) {
                    ForEach(links) { LinkChip(link: $0) }
                }
                .frame(maxWidth: width, alignment: .trailing)
            }
        }
        .task(id: stamp) {
            if text.contains("http://") || text.contains("https://") { book.want(task: task, stamp: stamp, store: store) }
        }
    }
}

/// One page, in the style of a sent file's chip.
private struct LinkChip: View {
    let link: PageLink

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        if let url = URL(string: link.url) {
            Link(destination: url) {
                HStack(spacing: 9) {
                    Image(systemName: link.icon).font(.system(size: 15)).foregroundStyle(Theme.muted)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(link.name).font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
                        if let from = link.from {
                            Text(from).font(.system(size: 11.5)).foregroundStyle(Theme.muted).lineLimit(1)
                        }
                    }
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 8)
                .frame(maxWidth: 240, alignment: .leading)
                .background(Theme.text.opacity(0.07), in: shape)
                .contentShape(shape)
            }
            .buttonStyle(.plain)
            .help(link.url)
            .accessibilityLabel("Link: \(link.name)\(link.from.map { ", \($0)" } ?? "")")
        }
    }
}

extension View {
    /// Chips under a message for the links in it that were read for the agent.
    func linkChips(task: Int, text: String, stamp: Int, width: CGFloat) -> some View {
        modifier(LinkChips(task: task, text: text, stamp: stamp, width: width))
    }
}
