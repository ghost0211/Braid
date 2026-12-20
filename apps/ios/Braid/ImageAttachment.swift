import SwiftUI
import ImageIO

struct ImageAttachment: View {
    let picture: Block.Picture
    let height: CGFloat
    @State private var thumbnail: UIImage?
    @State private var full: UIImage?
    @State private var showing = false
    @State private var failed = false

    private static func decode(_ data: Data, limit: Int) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: limit
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }

    static func prepare(_ data: Data) async -> Block.Picture? {
        guard let bytes = decode(data, limit: 2048)?.jpegData(compressionQuality: 0.85),
              bytes.count <= 11 * 1024 * 1024 else { return nil }
        return Block.Picture(mimeType: "image/jpeg", dataBase64: bytes.base64EncodedString())
    }

    private static func load(_ picture: Block.Picture, limit: Int) async -> UIImage? {
        guard let data = Data(base64Encoded: picture.dataBase64) else { return nil }
        return decode(data, limit: limit)
    }

    var body: some View {
        Group {
            if let thumbnail {
                Button { showing = true } label: {
                    Image(uiImage: thumbnail).resizable().scaledToFit().frame(maxHeight: height)
                        .clipShape(.rect(cornerRadius: 9))
                }.buttonStyle(.plain).accessibilityLabel("预览图片")
            } else if failed { Label("无法预览图片", systemImage: "photo").font(.caption) }
            else { ProgressView() }
        }
        .task(id: picture.dataBase64) {
            thumbnail = await Self.load(picture, limit: 600)
            failed = thumbnail == nil
        }
        .fullScreenCover(isPresented: $showing, onDismiss: { full = nil }) {
            ZStack(alignment: .topTrailing) {
                Color.black.ignoresSafeArea()
                if let image = full ?? thumbnail {
                    Image(uiImage: image).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                Button("关闭", systemImage: "xmark.circle.fill") { showing = false }
                    .labelStyle(.iconOnly).font(.title).foregroundStyle(.white).padding()
            }.task { full = await Self.load(picture, limit: 3000) }
        }
    }
}
