import AVFoundation
import PhotosUI
import SwiftUI
import CoreImage
import VisionKit

extension Pairing {
    init(qrText: String) throws {
        guard let link = URL(string: qrText.trimmingCharacters(in: .whitespacesAndNewlines))
        else { throw GatewayError.link }
        try self.init(link: link)
    }

    /// Read only the selected image, on a background executor, without saving the QR payload.
    static func readImage(_ data: Data) async throws -> Pairing {
        guard let image = CIImage(data: data, options: [.applyOrientationProperty: true]),
              let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: nil,
                                        options: [CIDetectorAccuracy: CIDetectorAccuracyHigh])
        else { throw GatewayError.link }
        let codes = detector.features(in: image)
            .compactMap { ($0 as? CIQRCodeFeature)?.messageString }
            .filter { $0.hasPrefix("braid://") }
        guard codes.count == 1 else { throw GatewayError.link }
        return try Pairing(qrText: codes[0])
    }
}

struct PairingActions: View {
    @Environment(Account.self) private var account
    @State private var scanning = false
    @State private var photo: PhotosPickerItem?
    @State private var reading = false

    var body: some View {
        HStack {
            Button { scanning = true } label: {
                Label("扫码添加", systemImage: "qrcode.viewfinder").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            PhotosPicker(selection: $photo, matching: .images) {
                if reading { ProgressView().frame(maxWidth: .infinity) }
                else { Label("从相册识别", systemImage: "photo").frame(maxWidth: .infinity) }
            }
            .buttonStyle(.bordered)
        }
        .controlSize(.large)
        .disabled(reading)
        .sheet(isPresented: $scanning) {
            ScanSheet { pair in
                account.apply(pair)
                scanning = false
            }
        }
        .task(id: photo) {
            guard let photo else { return }
            reading = true
            defer { reading = false; self.photo = nil }
            do {
                guard let data = try await photo.loadTransferable(type: Data.self) else { throw GatewayError.link }
                let pair = try await Pairing.readImage(data)
                try Task.checkCancellation()
                account.apply(pair)
            } catch {
                guard !Task.isCancelled else { return }
                if let issue = error as? GatewayError, case .address = issue {
                    account.problem = issue.localizedDescription
                } else {
                    account.problem = "请选一张只包含一个有效 Braid 配对二维码的清晰图片。"
                }
            }
        }
    }
}

private struct ScanSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var authorized = false
    @State private var failure: String?
    @State private var hint: String?
    let accept: (Pairing) -> Void

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                if let failure {
                    ContentUnavailableView("无法使用相机", systemImage: "camera.fill",
                        description: Text(failure + " 也可返回配对页，选择「从相册识别」或手动输入。"))
                } else if authorized && phase == .active {
                    CameraScanner { value in
                        do {
                            accept(try Pairing(qrText: value))
                            return true
                        } catch {
                            hint = error.localizedDescription
                            return false
                        }
                    } unavailable: {
                        failure = "扫描器暂时不可用。"
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 20))
                    .padding(.horizontal)
                    Text(hint ?? "将桌面端「配对新设备」的二维码对准相机")
                        .foregroundStyle(hint == nil ? Color.secondary : .orange)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal).padding(.bottom)
                } else {
                    ProgressView("正在打开相机…")
                }
            }
            .navigationTitle("扫码添加")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
        }
        .task(id: phase) {
            guard phase == .active else { return }
            guard DataScannerViewController.isSupported,
                  Bundle.main.object(forInfoDictionaryKey: "NSCameraUsageDescription") != nil else {
                failure = "当前设备或运行环境不支持相机扫描。"
                return
            }
            let allowed = await AVCaptureDevice.requestAccess(for: .video)
            guard !Task.isCancelled else { return }
            guard allowed else {
                failure = "请在系统设置中允许相机访问。使用 LiveContainer 时，请检查它的相机权限。"
                return
            }
            guard DataScannerViewController.isAvailable else {
                failure = "扫描器暂时不可用。"
                return
            }
            failure = nil
            authorized = true
        }
    }
}

private struct CameraScanner: UIViewControllerRepresentable {
    let receive: (String) -> Bool
    let unavailable: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            isHighFrameRateTrackingEnabled: false,
            isGuidanceEnabled: false,
            isHighlightingEnabled: true
        )
        scanner.delegate = context.coordinator
        Task { @MainActor [weak scanner] in
            guard let scanner, scanner.delegate != nil else { return }
            do { try scanner.startScanning() }
            catch { unavailable() }
        }
        return scanner
    }

    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.delegate = nil
        scanner.stopScanning()
    }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private let parent: CameraScanner
        private var done = false

        init(_ parent: CameraScanner) { self.parent = parent }

        func dataScanner(_ scanner: DataScannerViewController, didAdd addedItems: [RecognizedItem],
                         allItems: [RecognizedItem]) {
            guard !done else { return }
            for case .barcode(let barcode) in addedItems {
                if let text = barcode.payloadStringValue, parent.receive(text) {
                    done = true
                    scanner.stopScanning()
                    return
                }
            }
        }

        func dataScanner(_ scanner: DataScannerViewController,
                         becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            if !done { parent.unavailable() }
        }
    }
}
