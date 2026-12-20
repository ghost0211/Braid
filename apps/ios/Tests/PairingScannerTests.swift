import CoreImage
import CoreImage.CIFilterBuiltins
import XCTest
@testable import Braid

final class PairingScannerTests: XCTestCase {
    private let ticket = "braid://pair?v=1&url=http%3A%2F%2F100.88.12.34%3A7433&code=ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345&host=%E7%94%B5%E8%84%91"

    @MainActor
    func testCameraPayloadFillsWithoutExchanging() throws {
        let account = Account()
        account.apply(try Pairing(qrText: ticket))
        XCTAssertEqual(account.address, "http://100.88.12.34:7433")
        XCTAssertEqual(account.code, "ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345")
        XCTAssertNil(account.workspace)
        XCTAssertFalse(account.pairing)
    }

    func testDecodeDesktopQRImage() async throws {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(ticket.utf8)
        let qr = try XCTUnwrap(filter.outputImage)
        let rect = qr.extent.insetBy(dx: -6, dy: -6)
        let image = qr.composited(over: CIImage(color: .white).cropped(to: rect))
            .transformed(by: CGAffineTransform(scaleX: 10, y: 10))
        let png = try XCTUnwrap(CIContext().pngRepresentation(of: image, format: .RGBA8,
                                                              colorSpace: CGColorSpaceCreateDeviceRGB()))
        let pair = try await Pairing.readImage(png)
        XCTAssertEqual(pair.url.absoluteString, "http://100.88.12.34:7433")
        XCTAssertEqual(pair.code, "ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345")
    }

    func testPrivateLANRequiresConfirmation() throws {
        for host in ["192.168.0.2", "172.16.0.1", "172.31.255.254", "10.0.0.5"] {
            let pair = try Pairing(qrText: ticket.replacingOccurrences(of: "100.88.12.34", with: host))
            XCTAssertTrue(pair.requiresLANConfirmation)
        }
        XCTAssertFalse(try Pairing(qrText: ticket).requiresLANConfirmation)
        XCTAssertFalse(try Pairing(address: "https://example.org", code: "A").requiresLANConfirmation)
        for host in ["172.15.0.1", "172.32.0.1", "192.169.0.1", "10.0.0.1.example.org", "0.0.0.0"] {
            XCTAssertThrowsError(try Pairing(address: "http://" + host, code: "A"))
        }
    }

    func testRejectUnrelatedOrMalformedPayloads() {
        for value in ["https://example.org", "braid://pair?v=1", ticket + "&code=other",
                      ticket.replacingOccurrences(of: "v=1", with: "v=2")] {
            XCTAssertThrowsError(try Pairing(qrText: value))
        }
    }
}
