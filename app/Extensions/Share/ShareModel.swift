import SwiftUI
import UniformTypeIdentifiers
import WidgetKit
#if os(iOS)
import UIKit
#endif

/// A file that came in through the share sheet, ready to go up.
struct SharedFile: Identifiable {
    let id = UUID()
    var name: String
    var mime: String
    var data: Data
    var thumb: CGImage?
    /// Its id on the server once it is up, so a second try doesn't send it again.
    var uploaded: Int?

    var isImage: Bool { mime.hasPrefix("image/") }
    var sizeText: String { ByteCountFormatter.string(fromByteCount: Int64(data.count), countStyle: .file) }
}

/// What was shared, turned into a prompt and its files, and the sending of both.
@MainActor
final class ShareModel: ObservableObject {
    enum Phase: Equatable {
        case loading
        case ready
        /// Going up; the text says how far along.
        case sending(String)
        case sent
    }

    @Published var text = ""
    @Published private(set) var files: [SharedFile] = []
    @Published private(set) var phase = Phase.loading
    /// Why sending failed.
    @Published private(set) var problem: String?
    /// What was left out of what was shared, and why.
    @Published private(set) var note: String?
    /// Whether this device knows a server. Without one nothing can be sent.
    let paired: Bool
    private let client: () throws -> SBClient

    var busy: Bool {
        if case .sending = phase { return true }
        return false
    }
    var canSend: Bool {
        paired && phase == .ready && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    init(items: [NSExtensionItem], paired: Bool = SBShared.credentials.configured, client: @escaping () throws -> SBClient = { try SBClient.paired() }) {
        self.paired = paired
        self.client = client
        Task { await load(items) }
    }

    func remove(_ id: UUID) {
        guard !busy else { return }
        files.removeAll { $0.id == id }
    }

    // MARK: Reading what was shared

    private enum Piece {
        case file(SharedFile)
        case link(String)
        case text(String)
        case tooBig(String)
        case unreadable
    }

    private func load(_ items: [NSExtensionItem]) async {
        var texts: [String] = [], links: [String] = [], found: [SharedFile] = []
        var big: [String] = [], unread = 0, extra = 0
        for item in items {
            for provider in item.attachments ?? [] {
                switch await Self.piece(provider) {
                case .file(let f):
                    if found.count < SBClient.maxFiles { found.append(f) } else { extra += 1 }
                case .link(let l): if !links.contains(l) { links.append(l) }
                case .text(let t):
                    let t = t.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !t.isEmpty, !texts.contains(t) { texts.append(t) }
                case .tooBig(let name): big.append(name)
                case .unreadable: unread += 1
                }
            }
        }
        // Some apps hand the text over beside the attachments, not as one.
        if texts.isEmpty {
            for item in items {
                let t = (item.attributedContentText?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty, !texts.contains(t), !links.contains(t) { texts.append(t) }
            }
        }
        let body = texts.joined(separator: "\n\n")
        text = ([body] + links.filter { !body.contains($0) }).filter { !$0.isEmpty }.joined(separator: "\n")
        files = found
        var notes: [String] = []
        if !big.isEmpty { notes.append("\(big.joined(separator: ", ")) \(big.count == 1 ? "is" : "are") over 25 MB and \(big.count == 1 ? "was" : "were") left out.") }
        if extra > 0 { notes.append("Only the first \(SBClient.maxFiles) files were added.") }
        if unread > 0 { notes.append(unread == 1 ? "One item couldn't be read." : "\(unread) items couldn't be read.") }
        note = notes.isEmpty ? nil : notes.joined(separator: " ")
        phase = .ready
    }

    /// One shared item: a file on disk, a picture, a link, some text, or any other content as a file.
    private nonisolated static func piece(_ p: NSItemProvider) async -> Piece {
        func has(_ t: UTType) -> Bool { p.hasItemConformingToTypeIdentifier(t.identifier) }
        if has(.fileURL) {
            guard let url = await url(p, .fileURL), url.isFileURL else { return .unreadable }
            return file(at: url)
        }
        if has(.image) {
            if let type = p.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .image) == true }), let f = await copy(p, type) { return f }
            if let d = await data(p, UTType.image.identifier) {
                let kind = ImagePrep.sniff(d)
                return ready(d, name: (p.suggestedName ?? "image") + "." + (kind?.ext ?? "png"), mime: kind?.mime ?? "image/png")
            }
            #if os(iOS)
            // A screenshot on its way out of the screenshot editor is only a UIImage.
            if let d = await image(p) { return ready(d, name: (p.suggestedName ?? "screenshot") + ".png", mime: "image/png") }
            #endif
            return .unreadable
        }
        if has(.url) {
            guard let url = await url(p, .url) else { return .unreadable }
            return url.isFileURL ? file(at: url) : .link(url.absoluteString)
        }
        if has(.plainText) {
            guard let s = await string(p) else { return .unreadable }
            return .text(s)
        }
        // Anything else an app hands over as data: a PDF, a contact card, rich text.
        if let type = p.registeredTypeIdentifiers.first, let f = await copy(p, type) { return f }
        return .unreadable
    }

    /// A file's bytes as a piece: pictures made smaller first, then the size limit.
    private nonisolated static func ready(_ data: Data, name: String, mime: String) -> Piece {
        let out = ImagePrep.ready(data, name: name, mime: mime)
        guard !out.data.isEmpty else { return .unreadable }
        guard out.data.count <= SBClient.maxUpload else { return .tooBig(name) }
        let thumb = out.mime.hasPrefix("image/") ? ImagePrep.thumbnail(out.data, side: 168) : nil
        return .file(SharedFile(name: out.name, mime: out.mime, data: out.data, thumb: thumb))
    }

    private nonisolated static func file(at url: URL) -> Piece {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let name = url.lastPathComponent, mime = ImagePrep.mime(of: url)
        let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isDirectoryKey])
        if values?.isDirectory == true { return .unreadable }
        // A picture may come down under the limit once it is made smaller; nothing else does.
        if !mime.hasPrefix("image/"), (values?.fileSize ?? 0) > SBClient.maxUpload { return .tooBig(name) }
        guard let data = try? Data(contentsOf: url) else { return .unreadable }
        return ready(data, name: name, mime: mime)
    }

    /// The item as a file the system copies out for us: keeps the name the app gave it.
    private nonisolated static func copy(_ p: NSItemProvider, _ type: String) async -> Piece? {
        await withCheckedContinuation { c in
            _ = p.loadFileRepresentation(forTypeIdentifier: type) { url, _ in
                guard let url else { return c.resume(returning: nil) }
                // The copy is gone when this returns, so it is read here.
                var piece = file(at: url)
                if case .file(var f) = piece, f.mime == "application/octet-stream", let mime = UTType(type)?.preferredMIMEType {
                    f.mime = mime
                    piece = .file(f)
                }
                if case .unreadable = piece { return c.resume(returning: nil) }
                c.resume(returning: piece)
            }
        }
    }

    private nonisolated static func data(_ p: NSItemProvider, _ type: String) async -> Data? {
        await withCheckedContinuation { c in
            _ = p.loadDataRepresentation(forTypeIdentifier: type) { d, _ in c.resume(returning: d) }
        }
    }

    private nonisolated static func url(_ p: NSItemProvider, _ type: UTType) async -> URL? {
        await withCheckedContinuation { c in
            p.loadItem(forTypeIdentifier: type.identifier, options: nil) { v, _ in
                if let u = v as? URL { return c.resume(returning: u) }
                if let d = v as? Data { return c.resume(returning: URL(dataRepresentation: d, relativeTo: nil)) }
                if let s = v as? String { return c.resume(returning: URL(string: s)) }
                c.resume(returning: nil)
            }
        }
    }

    private nonisolated static func string(_ p: NSItemProvider) async -> String? {
        await withCheckedContinuation { c in
            p.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { v, _ in
                if let s = v as? String { return c.resume(returning: s) }
                if let a = v as? NSAttributedString { return c.resume(returning: a.string) }
                if let d = v as? Data { return c.resume(returning: String(data: d, encoding: .utf8)) }
                c.resume(returning: nil)
            }
        }
    }

    #if os(iOS)
    private nonisolated static func image(_ p: NSItemProvider) async -> Data? {
        guard p.canLoadObject(ofClass: UIImage.self) else { return nil }
        return await withCheckedContinuation { c in
            _ = p.loadObject(ofClass: UIImage.self) { v, _ in c.resume(returning: (v as? UIImage)?.pngData()) }
        }
    }
    #endif

    // MARK: Sending

    /// Uploads the files, then queues the task with the project left for switchboard to pick.
    func send() async {
        guard canSend else { return }
        problem = nil
        do {
            let client = try self.client()
            for i in files.indices where files[i].uploaded == nil {
                phase = .sending(files.count == 1 ? "Sending the file…" : "Sending file \(i + 1) of \(files.count)…")
                files[i].uploaded = try await client.upload(files[i].data, name: files[i].name, mime: files[i].mime)
            }
            phase = .sending("Starting the task…")
            let made = try await client.createTask(prompt: text.trimmingCharacters(in: .whitespacesAndNewlines), attachments: files.compactMap(\.uploaded))
            if let made { SBShared.started(made) }
            WidgetCenter.shared.reloadAllTimelines()
            phase = .sent
        } catch {
            problem = error.localizedDescription
            phase = .ready
        }
    }
}
