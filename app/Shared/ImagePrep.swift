import Foundation
import ImageIO
import UniformTypeIdentifiers

// Compiled into the app and into the share extension, so a shared picture goes up the same way as an attached one.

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
