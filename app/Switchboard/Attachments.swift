import ImageIO
import QuickLook
import SwiftUI
import UniformTypeIdentifiers
#if os(iOS)
import PhotosUI
#endif

// Files sent along with a prompt or a message. They are uploaded as soon as they are picked (POST /api/uploads)
// and the prompt then names them by id. In the transcript a user bubble shows the files it carried.

// MARK: Getting an image ready to send

/// Images are made smaller before they go up: at most 2000px on the long side, as JPEG. A small PNG (a
/// screenshot) stays a PNG, so its text stays sharp. Everything else is sent as it is.
enum ImagePrep {
    struct Out {
        var data: Data
        var name: String
        var mime: String
    }

    static let longest = 2000
    static let smallPNG = 1_500_000

    static func ready(_ data: Data, name: String, mime: String) -> Out {
        let asIs = Out(data: data, name: name, mime: mime)
        guard mime.hasPrefix("image/"), mime != "image/gif", mime != "image/svg+xml",
              let src = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let w = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let h = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue
        else { return asIs }
        let png = mime == "image/png", small = data.count < smallPNG
        if max(w, h) <= longest, (png && small) || mime == "image/jpeg" { return asIs }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: min(longest, max(w, h)),
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, options as CFDictionary) else { return asIs }
        let keepPNG = png && small
        let type = keepPNG ? UTType.png : UTType.jpeg
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil) else { return asIs }
        CGImageDestinationAddImage(dest, cg, keepPNG ? nil : [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        guard CGImageDestinationFinalize(dest), out.length > 0 else { return asIs }
        let stem = (name as NSString).deletingPathExtension
        return Out(data: out as Data, name: (stem.isEmpty ? "image" : stem) + (keepPNG ? ".png" : ".jpg"), mime: keepPNG ? "image/png" : "image/jpeg")
    }

    /// A small picture of an image, for a chip or a bubble. nil when the bytes aren't an image.
    static func thumbnail(_ data: Data, side: Int) -> CGImage? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: side,
        ]
        return CGImageSourceCreateThumbnailAtIndex(src, 0, options as CFDictionary)
    }

    /// What kind of image these bytes are, for data that came without a name: ("image/png", "png").
    static func sniff(_ data: Data) -> (mime: String, ext: String)? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil),
              let id = CGImageSourceGetType(src) as String?,
              let type = UTType(id), let mime = type.preferredMIMEType
        else { return nil }
        return (mime, type.preferredFilenameExtension ?? "img")
    }

    static func mime(of url: URL) -> String {
        UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
    }
}

// MARK: Files being attached

/// The files picked for the message being written: each is uploaded as soon as it's added.
@MainActor
final class Uploads: ObservableObject {
    struct Item: Identifiable {
        enum Phase: Equatable {
            case preparing
            case sending(Double)
            case done(Attachment)
            case failed(String)
        }

        let id = UUID()
        var name: String
        var mime: String
        var thumb: CGImage?
        var phase = Phase.preparing
        /// The bytes to send, kept until they are up (to try again).
        fileprivate var data: Data?

        var isImage: Bool { mime.hasPrefix("image/") }
        /// The uploaded file, once it is up.
        var file: Attachment? {
            if case .done(let a) = phase { return a }
            return nil
        }
        /// Why it didn't go up.
        var failure: String? {
            if case .failed(let why) = phase { return why }
            return nil
        }
        /// How much has gone up (0...1) while it is on its way; nil once it is up or has failed.
        var sent: Double? {
            switch phase {
            case .preparing: return 0
            case .sending(let p): return p
            default: return nil
            }
        }
    }

    static let limit = 10
    static let maxBytes = 25 * 1024 * 1024
    /// What a failed file's chip is told to do with: "A file didn't upload. Remove it, or click it to try again."
    #if os(macOS)
    static let press = "click"
    #else
    static let press = "tap"
    #endif
    static let failedNote = "A file didn't upload. Remove it, or \(press) it to try again."

    @Published private(set) var items: [Item] = []
    /// Why the last file wasn't taken, e.g. the limit.
    @Published var note: String?
    /// Whether the composer these belong to has the keyboard: a paste goes to it.
    var focused = false
    private var jobs: [UUID: Task<Void, Never>] = [:]

    var isEmpty: Bool { items.isEmpty }
    /// Something is still on its way up: the message waits for it.
    var busy: Bool { items.contains { $0.sent != nil } }
    var failed: Bool { items.contains { $0.failure != nil } }
    /// The upload ids to send with the message.
    var ids: [Int] { items.compactMap { $0.file?.id } }
    /// Nothing is in flight or failed, so the message can go.
    var settled: Bool { !busy && !failed }

    private func index(_ id: UUID) -> Int? { items.firstIndex { $0.id == id } }

    /// Add a file whose bytes are read by `load` (off the main thread).
    func add(name: String, mime: String, store: Store, load: @escaping @Sendable () throws -> Data) {
        guard items.count < Self.limit else {
            note = "Up to \(Self.limit) files at a time."
            return
        }
        note = nil
        let item = Item(name: name, mime: mime)
        let id = item.id
        items.append(item)
        jobs[id] = Task { [weak self] in
            let made = await Task.detached(priority: .userInitiated) { () -> (ImagePrep.Out, CGImage?)? in
                guard let data = try? load() else { return nil }
                let out = ImagePrep.ready(data, name: name, mime: mime)
                return (out, out.mime.hasPrefix("image/") ? ImagePrep.thumbnail(out.data, side: 240) : nil)
            }.value
            guard let self, let i = self.index(id), !Task.isCancelled else { return }
            guard let (out, thumb) = made else {
                self.items[i].phase = .failed("Couldn't read the file.")
                return
            }
            self.items[i].name = out.name
            self.items[i].mime = out.mime
            self.items[i].thumb = thumb
            guard out.data.count <= Self.maxBytes else {
                self.items[i].phase = .failed("Over 25 MB.")
                return
            }
            self.items[i].data = out.data
            await self.send(id, store: store)
        }
    }

    func add(data: Data, name: String, mime: String, store: Store) {
        add(name: name, mime: mime, store: store) { data }
    }

    /// A file picked from disk or dropped on the composer.
    func add(file url: URL, store: Store) {
        let mime = ImagePrep.mime(of: url)
        // An image shrinks before it goes; anything else has to fit as it is.
        let limit = Self.maxBytes
        let cap = mime.hasPrefix("image/") ? 8 * limit : limit
        add(name: url.lastPathComponent, mime: mime, store: store) {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            if let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > cap {
                // Stands in for the file: the size check after this turns it away as too big.
                return Data(count: limit + 1)
            }
            return try Data(contentsOf: url)
        }
    }

    /// Files and images dragged onto the composer. True when it took any.
    func add(providers: [NSItemProvider], store: Store) -> Bool {
        var took = false
        for p in providers {
            if p.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                took = true
                _ = p.loadObject(ofClass: URL.self) { url, _ in
                    guard let url, url.isFileURL else { return }
                    Task { @MainActor in self.add(file: url, store: store) }
                }
            } else if p.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                took = true
                let name = p.suggestedName
                p.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
                    guard let data else { return }
                    Task { @MainActor in self.add(image: data, name: name, store: store) }
                }
            }
        }
        return took
    }

    /// Image bytes that came without a file: from the clipboard, a drag, the camera.
    func add(image data: Data, name: String? = nil, store: Store) {
        let kind = ImagePrep.sniff(data) ?? ("image/png", "png")
        let stem = ((name ?? "") as NSString).deletingPathExtension
        add(data: data, name: (stem.isEmpty ? "Image" : stem) + "." + kind.ext, mime: kind.mime, store: store)
    }

    func retry(_ id: UUID, store: Store) {
        guard let i = index(id), items[i].failure != nil, items[i].data != nil else { return }
        jobs[id] = Task { [weak self] in await self?.send(id, store: store) }
    }

    func remove(_ id: UUID) {
        jobs.removeValue(forKey: id)?.cancel()
        items.removeAll { $0.id == id }
        note = nil
    }

    /// The message went: start the next one with nothing attached.
    func clear() {
        for job in jobs.values { job.cancel() }
        jobs = [:]
        items = []
        note = nil
    }

    private func send(_ id: UUID, store: Store) async {
        guard let i = index(id), let data = items[i].data else { return }
        items[i].phase = .sending(0)
        do {
            let file = try await store.upload(data, name: items[i].name, mime: items[i].mime) { [weak self] sent in
                Task { @MainActor in
                    guard let self, let i = self.index(id), case .sending = self.items[i].phase else { return }
                    self.items[i].phase = .sending(sent)
                }
            }
            guard let i = index(id) else { return }
            Uploaded.shared.keep(file.id, data: data, thumb: items[i].thumb)
            items[i].phase = .done(file)
            items[i].data = nil
        } catch {
            guard let i = index(id), !Task.isCancelled else { return }
            items[i].phase = .failed((error as? URLError)?.code == .cancelled ? "Stopped." : error.localizedDescription)
        }
    }

    #if os(macOS)
    /// ⌘V in the composer: files copied in the Finder, or a copied image, become attachments. False when the
    /// clipboard holds neither, so the text field pastes as usual.
    func paste(store: Store) -> Bool {
        let board = NSPasteboard.general
        if let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty {
            for url in urls { add(file: url, store: store) }
            return true
        }
        // Text copied from some apps comes with a picture of itself: that pastes as text.
        guard board.string(forType: .string) == nil, let data = Self.clipboardImage() else { return false }
        add(image: data, name: "Pasted image", store: store)
        return true
    }

    static func clipboardImage() -> Data? {
        let board = NSPasteboard.general
        if let png = board.data(forType: .png) { return png }
        guard let tiff = board.data(forType: .tiff), let rep = NSBitmapImageRep(data: tiff) else { return nil }
        return rep.representation(using: .png, properties: [:])
    }
    #else
    /// The image on the clipboard, if it holds one.
    func paste(store: Store) -> Bool {
        // A PNG keeps a screenshot sharp but drops which way up a photo is, so a turned photo goes as a JPEG.
        guard let image = UIPasteboard.general.image,
              let data = image.imageOrientation == .up ? image.pngData() : image.jpegData(compressionQuality: 0.95)
        else { return false }
        add(image: data, name: "Pasted image", store: store)
        return true
    }
    #endif
}

// MARK: Bytes already on the server

/// Uploaded files' bytes and thumbnails, kept in memory so a bubble's picture is fetched once.
@MainActor
final class Uploaded {
    static let shared = Uploaded()
    private let bytes = NSCache<NSNumber, NSData>()
    private let thumbs = NSCache<NSNumber, CGImage>()
    private var loading: [Int: Task<Data, Error>] = [:]

    private init() {
        bytes.totalCostLimit = 96 * 1024 * 1024
        thumbs.countLimit = 300
    }

    func keep(_ id: Int, data: Data, thumb: CGImage?) {
        bytes.setObject(data as NSData, forKey: id as NSNumber, cost: data.count)
        if let thumb { thumbs.setObject(thumb, forKey: id as NSNumber) }
    }

    func clear() {
        bytes.removeAllObjects()
        thumbs.removeAllObjects()
        loading = [:]
    }

    func data(_ id: Int, store: Store) async throws -> Data {
        if let d = bytes.object(forKey: id as NSNumber) { return d as Data }
        if let job = loading[id] { return try await job.value }
        let job = Task { try await store.bytes(upload: id) }
        loading[id] = job
        defer { loading[id] = nil }
        let d = try await job.value
        bytes.setObject(d as NSData, forKey: id as NSNumber, cost: d.count)
        return d
    }

    func thumb(_ id: Int, store: Store) async throws -> CGImage? {
        if let t = thumbs.object(forKey: id as NSNumber) { return t }
        let d = try await data(id, store: store)
        let t = await Task.detached(priority: .utility) { ImagePrep.thumbnail(d, side: 480) }.value
        if let t { thumbs.setObject(t, forKey: id as NSNumber) }
        return t
    }

    /// The file on disk under its own name, for Quick Look.
    func file(_ a: Attachment, store: Store) async throws -> URL {
        let d = try await data(a.id, store: store)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("switchboard-files/\(a.id)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var name = a.name.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: ":", with: "-")
        if name.isEmpty || name.hasPrefix(".") { name = "file" + name }
        let url = dir.appendingPathComponent(name)
        if (try? Data(contentsOf: url, options: .mappedIfSafe).count) != d.count { try d.write(to: url, options: .atomic) }
        return url
    }
}

// MARK: In the composer

/// The picked files above a composer's text: a thumbnail or a name each, how its upload is going, and a way
/// to take it off.
struct AttachmentTray: View {
    @EnvironmentObject var store: Store
    @ObservedObject var uploads: Uploads

    var body: some View {
        if !uploads.isEmpty || uploads.note != nil {
            VStack(alignment: .leading, spacing: 6) {
                if !uploads.isEmpty {
                    ScrollView(.horizontal) {
                        HStack(spacing: 8) {
                            ForEach(uploads.items) { PendingChip(item: $0, retry: { uploads.retry($0, store: store) }, remove: { uploads.remove($0) }) }
                        }
                        .padding(.top, 6)
                        .padding(.trailing, 6)
                        .padding(.horizontal, 4)
                    }
                    .scrollIndicators(.hidden)
                }
                if let note = uploads.note {
                    Text(note).font(.system(size: 12)).foregroundStyle(Theme.muted).padding(.horizontal, 4)
                }
            }
        }
    }
}

private struct PendingChip: View {
    let item: Uploads.Item
    let retry: (UUID) -> Void
    let remove: (UUID) -> Void

    private var failure: String? { item.failure }
    private var sent: Double? { item.sent }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        Group {
            if let thumb = item.thumb {
                Image(decorative: thumb, scale: 1).resizable().scaledToFill().frame(width: 56, height: 56)
            } else {
                HStack(spacing: 8) {
                    Image(systemName: item.isImage ? "photo" : "doc").font(.system(size: 15)).foregroundStyle(Theme.muted)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(item.name).font(.system(size: 12.5, weight: .medium)).lineLimit(1).truncationMode(.middle)
                        Text(failure ?? (sent == nil ? "Ready" : "Uploading…")).font(.system(size: 11)).foregroundStyle(failure == nil ? Theme.muted : Theme.bad).lineLimit(1)
                    }
                }
                .padding(.horizontal, 10)
                .frame(maxWidth: 190, minHeight: 56, alignment: .leading)
                .background(Theme.inset)
            }
        }
        .overlay {
            if let sent, item.thumb != nil {
                ZStack {
                    Theme.surface.opacity(0.6)
                    Ring(value: sent)
                }
            } else if failure != nil, item.thumb != nil {
                ZStack {
                    Theme.surface.opacity(0.7)
                    Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 15)).foregroundStyle(Theme.bad)
                }
            }
        }
        .clipShape(shape)
        .overlay(shape.strokeBorder(failure == nil ? Theme.rule : Theme.bad.opacity(0.6), lineWidth: 1))
        .overlay(alignment: .bottomTrailing) {
            if let sent, item.thumb == nil { Ring(value: sent).padding(6) }
        }
        .contentShape(shape)
        .onTapGesture { if failure != nil { retry(item.id) } }
        .help(failure.map { "\($0) \(Uploads.press.capitalized) it to try again." } ?? item.name)
        .overlay(alignment: .topTrailing) {
            Button { remove(item.id) } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 8, weight: .bold))
                    .foregroundStyle(Theme.bg)
                    .frame(width: 18, height: 18)
                    .background(Theme.text, in: Circle())
                    .overlay(Circle().strokeBorder(Theme.surface, lineWidth: 1.5))
                    .roomToTap()
            }
            .buttonStyle(.plain)
            .offset(x: 6, y: -6)
            .accessibilityLabel("Remove \(item.name)")
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(failure.map { "\(item.name), didn't upload: \($0)" } ?? (sent == nil ? item.name : "\(item.name), uploading"))
    }
}

/// How far an upload has got, as a small ring.
private struct Ring: View {
    let value: Double

    var body: some View {
        ZStack {
            Circle().stroke(Theme.rule, lineWidth: 2.5)
            Circle().trim(from: 0, to: max(0.04, min(1, value)))
                .stroke(Theme.text, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .animation(.easeOut(duration: 0.2), value: value)
        }
        .frame(width: 18, height: 18)
    }
}

/// The paperclip in a composer. On a Mac it opens the file picker; on an iPhone a menu of the photo library,
/// the camera, Files, and the image on the clipboard when there is one.
struct AttachButton: View {
    @EnvironmentObject var store: Store
    @ObservedObject var uploads: Uploads
    @State private var picking = false
    @State private var over = false
    #if os(iOS)
    @State private var photos = false
    @State private var camera = false
    @State private var picked: [PhotosPickerItem] = []
    @State private var clipboardHasImage = false
    #endif

    private var face: some View {
        Image(systemName: "paperclip")
            .font(.callout)
            .foregroundStyle(Theme.text)
            .padding(.horizontal, 8)
            .padding(.vertical, Theme.tap)
            .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
    }

    var body: some View {
        control
            .fixedSize()
            .background(Theme.text.opacity(over ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .onPointer { over = $0 }
            .help("Attach files or images")
            .accessibilityLabel("Attach files")
            .fileImporter(isPresented: $picking, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
                guard case .success(let urls) = result else { return }
                for url in urls { uploads.add(file: url, store: store) }
            }
    }

    #if os(macOS)
    private var control: some View {
        Button { picking = true } label: { face }.buttonStyle(.plain)
    }
    #else
    private var control: some View {
        Menu {
            Button { photos = true } label: { Label("Photo library", systemImage: "photo.on.rectangle") }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button { camera = true } label: { Label("Take photo", systemImage: "camera") }
            }
            Button { picking = true } label: { Label("Choose files", systemImage: "folder") }
            if clipboardHasImage {
                Button { _ = uploads.paste(store: store) } label: { Label("Paste image", systemImage: "doc.on.clipboard") }
            }
        } label: {
            face
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .photosPicker(isPresented: $photos, selection: $picked, maxSelectionCount: Uploads.limit, matching: .images)
        .onChange(of: picked) {
            let items = picked
            guard !items.isEmpty else { return }
            picked = []
            Task {
                for (n, item) in items.enumerated() {
                    guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
                    uploads.add(image: data, name: items.count > 1 ? "Photo \(n + 1)" : "Photo", store: store)
                }
            }
        }
        .fullScreenCover(isPresented: $camera) {
            CameraPicker { data in
                if let data { uploads.add(image: data, name: "Photo", store: store) }
            }
            .ignoresSafeArea()
        }
        .onAppear { clipboardHasImage = UIPasteboard.general.hasImages }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            clipboardHasImage = UIPasteboard.general.hasImages
        }
        .onReceive(NotificationCenter.default.publisher(for: UIPasteboard.changedNotification)) { _ in
            clipboardHasImage = UIPasteboard.general.hasImages
        }
    }
    #endif
}

#if os(iOS)
/// The camera, for one photo.
private struct CameraPicker: UIViewControllerRepresentable {
    @Environment(\.dismiss) private var dismiss
    let done: (Data?) -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let c = UIImagePickerController()
        c.sourceType = .camera
        c.delegate = context.coordinator
        return c
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        private let owner: CameraPicker
        init(_ owner: CameraPicker) { self.owner = owner }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            owner.done((info[.originalImage] as? UIImage)?.jpegData(compressionQuality: 0.9))
            owner.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            owner.done(nil)
            owner.dismiss()
        }
    }
}
#endif

extension View {
    /// A composer takes files dropped on it, and on a Mac files or an image pasted with ⌘V while it has the
    /// keyboard. `targeted` is true while a drag is over it.
    func takesAttachments(_ uploads: Uploads, store: Store, focused: Bool, targeted: Binding<Bool>) -> some View {
        modifier(TakesAttachments(uploads: uploads, store: store, focused: focused, targeted: targeted))
    }
}

private struct TakesAttachments: ViewModifier {
    let uploads: Uploads
    let store: Store
    let focused: Bool
    @Binding var targeted: Bool
    #if os(macOS)
    @State private var monitor: Any?
    #endif

    func body(content: Content) -> some View {
        content
            .onDrop(of: [.fileURL, .image], isTargeted: $targeted) { uploads.add(providers: $0, store: store) }
            #if os(macOS)
            .onChange(of: focused, initial: true) { uploads.focused = focused }
            .onAppear {
                guard monitor == nil else { return }
                // The text field would swallow ⌘V and paste nothing for an image, so the key is read first.
                let store = store
                weak let target = uploads
                monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                    guard let uploads = target, uploads.focused,
                          event.modifierFlags.intersection(.deviceIndependentFlagsMask).subtracting(.capsLock) == .command,
                          event.charactersIgnoringModifiers?.lowercased() == "v",
                          uploads.paste(store: store)
                    else { return event }
                    return nil
                }
            }
            .onDisappear {
                if let monitor { NSEvent.removeMonitor(monitor) }
                monitor = nil
                uploads.focused = false
            }
            #endif
    }
}

// MARK: In the transcript

/// The files a message carried: pictures as thumbnails, the rest as named chips. Each opens in Quick Look.
struct AttachmentStrip: View {
    @EnvironmentObject var store: Store
    let files: [Attachment]
    @State private var preview: URL?
    @State private var opening: Int?
    @State private var problem: String?

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            Flow(spacing: 6, lineSpacing: 6) {
                ForEach(files) { file in
                    Button { open(file) } label: {
                        Group {
                            if file.isImage { RemoteThumb(file: file) } else { FileChip(file: file) }
                        }
                        .overlay {
                            if opening == file.id {
                                ZStack {
                                    Theme.surface.opacity(0.6)
                                    ProgressView().controlSize(.small)
                                }
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            }
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(file.isImage ? "Image" : "File") \(file.name)")
                    .help(file.name)
                }
            }
            if let problem {
                Text(problem).font(.system(size: 12)).foregroundStyle(Theme.bad)
            }
        }
        .quickLookPreview($preview)
    }

    private func open(_ file: Attachment) {
        guard opening == nil else { return }
        opening = file.id
        Task {
            defer { opening = nil }
            do {
                preview = try await Uploaded.shared.file(file, store: store)
                problem = nil
            } catch {
                problem = "Couldn't open \(file.name): \(error.localizedDescription)"
            }
        }
    }
}

/// A picture that was sent, fetched with the token and drawn small.
private struct RemoteThumb: View {
    @EnvironmentObject var store: Store
    let file: Attachment
    @State private var image: CGImage?
    @State private var failed = false

    private static let height: CGFloat = 132

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        Group {
            if let image {
                let ratio = CGFloat(image.width) / CGFloat(max(image.height, 1))
                Image(decorative: image, scale: 1)
                    .resizable()
                    .scaledToFill()
                    .frame(width: min(max(Self.height * ratio, 72), 230), height: Self.height)
            } else {
                ZStack {
                    Theme.inset
                    if failed {
                        Image(systemName: "photo").font(.system(size: 18)).foregroundStyle(Theme.faint)
                    } else {
                        ProgressView().controlSize(.small)
                    }
                }
                .frame(width: Self.height, height: Self.height)
            }
        }
        .clipShape(shape)
        .overlay(shape.strokeBorder(Theme.rule, lineWidth: 1))
        .contentShape(shape)
        .task(id: file.id) {
            guard image == nil else { return }
            do {
                image = try await Uploaded.shared.thumb(file.id, store: store)
                failed = image == nil
            } catch {
                failed = !Task.isCancelled
            }
        }
    }
}

/// A file that isn't a picture: its name and size.
private struct FileChip: View {
    let file: Attachment

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        HStack(spacing: 9) {
            Image(systemName: "doc").font(.system(size: 15)).foregroundStyle(Theme.muted)
            VStack(alignment: .leading, spacing: 1) {
                Text(file.name).font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                Text(file.sizeText).font(.system(size: 11.5)).foregroundStyle(Theme.muted)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .frame(maxWidth: 240, alignment: .leading)
        .background(Theme.text.opacity(0.07), in: shape)
        .contentShape(shape)
    }
}
