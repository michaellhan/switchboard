#if os(iOS)
import Photos
import SwiftUI
import UniformTypeIdentifiers

// The iPhone's newest pictures, one tap from a composer: a screenshot taken a minute ago is offered above the text,
// and the paperclip opens a sheet with the latest photos and screenshots ahead of the full library.

// MARK: The newest pictures

@MainActor
final class RecentPhotos: NSObject, ObservableObject, PHPhotoLibraryChangeObserver {
    static let shared = RecentPhotos()
    /// How long a new picture is offered above the composer.
    static let freshFor: TimeInterval = 15 * 60

    @Published private(set) var status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    @Published private(set) var assets: [PHAsset] = []
    /// Pictures already attached or waved away: the suggestion doesn't come back for them.
    @Published private(set) var used: Set<String> = []
    private var watching = false

    var allowed: Bool { status == .authorized || status == .limited }

    /// The newest picture when it was taken in the last few minutes and hasn't been used: most often a screenshot.
    func fresh(at now: Date) -> PHAsset? {
        guard let a = assets.first, let made = a.creationDate, now.timeIntervalSince(made) < Self.freshFor,
              !used.contains(a.localIdentifier) else { return nil }
        return a
    }

    func ask() async {
        status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        refresh()
    }

    func refresh() {
        status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard allowed else { assets = []; return }
        if !watching {
            PHPhotoLibrary.shared().register(self)
            watching = true
        }
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.fetchLimit = 60
        var list: [PHAsset] = []
        PHAsset.fetchAssets(with: .image, options: options).enumerateObjects { a, _, _ in list.append(a) }
        assets = list
    }

    func use(_ asset: PHAsset) { used.insert(asset.localIdentifier) }

    nonisolated func photoLibraryDidChange(_ changeInstance: PHChange) {
        Task { @MainActor in self.refresh() }
    }

    /// A square picture of it for a tile.
    func thumb(_ asset: PHAsset, side: CGFloat) async -> UIImage? {
        await withCheckedContinuation { done in
            let options = PHImageRequestOptions()
            options.deliveryMode = .highQualityFormat
            options.resizeMode = .fast
            options.isNetworkAccessAllowed = true
            let px = side * UIScreen.main.scale
            PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: px, height: px), contentMode: .aspectFill, options: options) { image, _ in
                done.resume(returning: image)
            }
        }
    }

    static func isScreenshot(_ asset: PHAsset) -> Bool { asset.mediaSubtypes.contains(.photoScreenshot) }

    /// "just now", "4 min ago", "2 hr ago", or the day.
    static func age(_ asset: PHAsset, at now: Date) -> String {
        guard let made = asset.creationDate else { return "" }
        let s = max(0, now.timeIntervalSince(made))
        if s < 60 { return "just now" }
        if s < 3600 { return "\(Int(s / 60)) min ago" }
        if s < 86400 { return "\(Int(s / 3600)) hr ago" }
        return made.formatted(.dateTime.month(.abbreviated).day())
    }
}

extension Uploads {
    /// A picture from the library, by its asset: the chip shows at once and the bytes are read off the main thread.
    func add(asset: PHAsset, store: Store) {
        RecentPhotos.shared.use(asset)
        let resource = PHAssetResource.assetResources(for: asset).first { $0.type == .photo || $0.type == .fullSizePhoto }
        let type = resource.flatMap { UTType($0.uniformTypeIdentifier) } ?? .jpeg
        let stem = RecentPhotos.isScreenshot(asset) ? "Screenshot" : "Photo"
        let name = stem + "." + (type.preferredFilenameExtension ?? "jpg")
        let mime = type.preferredMIMEType ?? "image/jpeg"
        add(name: name, mime: mime, store: store) {
            let options = PHImageRequestOptions()
            options.isSynchronous = true
            options.isNetworkAccessAllowed = true
            options.deliveryMode = .highQualityFormat
            options.version = .current
            var out: Data?
            PHImageManager.default().requestImageDataAndOrientation(for: asset, options: options) { data, _, _, _ in out = data }
            guard let out else { throw CocoaError(.fileReadUnknown) }
            return out
        }
    }
}

// MARK: Pieces

/// A library picture filling its frame.
struct AssetThumb: View {
    let asset: PHAsset
    let side: CGFloat
    @State private var image: UIImage?

    var body: some View {
        Theme.inset
            .overlay {
                if let image { Image(uiImage: image).resizable().scaledToFill() }
            }
            .clipped()
            .task(id: asset.localIdentifier) { image = await RecentPhotos.shared.thumb(asset, side: side) }
    }
}

/// Above a composer: the screenshot (or photo) taken in the last few minutes, added with one tap.
struct FreshPhotoSuggestion: View {
    @EnvironmentObject var store: Store
    @ObservedObject var uploads: Uploads
    @ObservedObject private var recent = RecentPhotos.shared

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            if uploads.items.count < Uploads.limit, let asset = recent.fresh(at: context.date) {
                let shot = RecentPhotos.isScreenshot(asset)
                HStack(spacing: 10) {
                    Button { uploads.add(asset: asset, store: store) } label: {
                        HStack(spacing: 10) {
                            AssetThumb(asset: asset, side: 44)
                                .frame(width: 44, height: 44)
                                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                            VStack(alignment: .leading, spacing: 1) {
                                Text(shot ? "Add your screenshot" : "Add your latest photo")
                                    .font(.ui(14, weight: .semibold))
                                    .foregroundStyle(Theme.text)
                                Text("Taken \(RecentPhotos.age(asset, at: context.date))")
                                    .font(.ui(12))
                                    .foregroundStyle(Theme.muted)
                            }
                            Spacer(minLength: 0)
                            Image(systemName: "plus.circle.fill")
                                .font(.ui(22))
                                .foregroundStyle(Theme.text)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(shot ? "Attach the screenshot you just took" : "Attach the photo you just took")
                    Button { recent.use(asset) } label: {
                        Image(systemName: "xmark")
                            .font(.ui(12, weight: .semibold))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 36, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Not this one")
                }
                .padding(.leading, 6)
                .padding(.vertical, 6)
                .background(Theme.inset, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .transition(.opacity)
            }
        }
        .onAppear { if recent.allowed { recent.refresh() } }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            if recent.allowed { recent.refresh() }
        }
    }
}

// MARK: The attach sheet

/// What the paperclip opens on an iPhone: ways in along the top, then the newest pictures to tap and add.
struct AttachSheet: View {
    enum Way { case library, camera, files }

    @EnvironmentObject var store: Store
    @ObservedObject var uploads: Uploads
    let canPaste: Bool
    /// Close the sheet and open another picker.
    let open: (Way) -> Void
    @ObservedObject private var recent = RecentPhotos.shared
    @Environment(\.dismiss) private var dismiss
    @State private var chosen: [String] = []

    private var room: Int { Uploads.limit - uploads.items.count }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Attach").font(.ui(17, weight: .semibold)).foregroundStyle(Theme.text)
                Spacer()
                Button(chosen.isEmpty ? "Cancel" : "Add \(chosen.count)") { finish() }
                    .font(.ui(16, weight: chosen.isEmpty ? .regular : .semibold))
                    .foregroundStyle(Theme.text)
                    .frame(minHeight: 44)
            }
            .padding(.horizontal, 18)
            .padding(.top, 10)
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    way("photo.on.rectangle", "All photos") { open(.library) }
                    if UIImagePickerController.isSourceTypeAvailable(.camera) { way("camera", "Camera") { open(.camera) } }
                    way("folder", "Files") { open(.files) }
                    if canPaste {
                        way("doc.on.clipboard", "Paste") {
                            _ = uploads.paste(store: store)
                            dismiss()
                        }
                    }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 10)
            }
            .scrollIndicators(.hidden)
            content
        }
        .background(Theme.bg)
        .onAppear { recent.refresh() }
    }

    @ViewBuilder private var content: some View {
        if recent.allowed {
            if recent.assets.isEmpty {
                Spacer()
                Text("No photos yet.").font(.ui(14)).foregroundStyle(Theme.muted)
                Spacer()
            } else {
                grid
            }
        } else {
            VStack(spacing: 12) {
                Image(systemName: "photo.stack").font(.ui(30)).foregroundStyle(Theme.muted)
                Text(recent.status == .notDetermined
                     ? "See your latest screenshots and photos here, and add one with a tap."
                     : "Switchboard can't see your photos. Allow it in Settings to pick recent screenshots here.")
                    .font(.ui(14))
                    .foregroundStyle(Theme.muted)
                    .multilineTextAlignment(.center)
                Button {
                    if recent.status == .notDetermined {
                        Task { await recent.ask() }
                    } else if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                } label: {
                    Text(recent.status == .notDetermined ? "Show recent photos" : "Open Settings")
                        .font(.ui(15, weight: .semibold))
                        .foregroundStyle(Theme.bg)
                        .padding(.horizontal, 18)
                        .frame(minHeight: 44)
                        .background(Theme.text, in: Capsule())
                }
                .buttonStyle(.plain)
            }
            .padding(28)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private var grid: some View {
        let now = Date()
        return ScrollView {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 3), count: 3), spacing: 3) {
                ForEach(recent.assets, id: \.localIdentifier) { asset in
                    tile(asset, now: now)
                }
            }
            .padding(.horizontal, 3)
            .padding(.bottom, 20)
        }
    }

    private func tile(_ asset: PHAsset, now: Date) -> some View {
        let id = asset.localIdentifier
        let order = chosen.firstIndex(of: id)
        let fresh = asset.creationDate.map { now.timeIntervalSince($0) < RecentPhotos.freshFor } ?? false
        return Button { toggle(id) } label: {
            Color.clear
                .aspectRatio(1, contentMode: .fit)
                .overlay { AssetThumb(asset: asset, side: 130) }
                .clipped()
                .overlay(alignment: .bottomLeading) {
                    if fresh || RecentPhotos.isScreenshot(asset) {
                        Text(fresh ? RecentPhotos.age(asset, at: now) : "Screenshot")
                            .font(.ui(11, weight: .semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(.black.opacity(0.55), in: Capsule())
                            .padding(5)
                    }
                }
                .overlay(alignment: .topTrailing) {
                    ZStack {
                        Circle().fill(order == nil ? Color.black.opacity(0.25) : Theme.text)
                        Circle().strokeBorder(.white, lineWidth: 1.5)
                        if let order { Text("\(order + 1)").font(.ui(12, weight: .bold)).foregroundStyle(Theme.bg) }
                    }
                    .frame(width: 24, height: 24)
                    .padding(6)
                }
                .overlay { if order != nil { Rectangle().strokeBorder(Theme.text, lineWidth: 3) } }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(RecentPhotos.isScreenshot(asset) ? "Screenshot, \(RecentPhotos.age(asset, at: now))" : "Photo, \(RecentPhotos.age(asset, at: now))")
        .accessibilityAddTraits(order != nil ? .isSelected : [])
    }

    private func way(_ symbol: String, _ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
                .font(.ui(14, weight: .medium))
                .foregroundStyle(Theme.text)
                .padding(.horizontal, 14)
                .frame(minHeight: 40)
                .background(Theme.text.opacity(0.08), in: Capsule())
        }
        .buttonStyle(.plain)
    }

    private func toggle(_ id: String) {
        if let i = chosen.firstIndex(of: id) {
            chosen.remove(at: i)
        } else if chosen.count < room {
            chosen.append(id)
        }
    }

    private func finish() {
        let byId = Dictionary(recent.assets.map { ($0.localIdentifier, $0) }, uniquingKeysWith: { a, _ in a })
        for id in chosen { if let a = byId[id] { uploads.add(asset: a, store: store) } }
        dismiss()
    }
}
#endif
